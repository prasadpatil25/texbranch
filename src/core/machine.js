// The sync engine: a machine's state, committed and restored.
//
// Implements the eight-phase protocol. Three of its steps exist because of
// something measured rather than something assumed, and each is marked below:
// the flush in P1, reading chunks through the device in P3, and restoring onto
// the base image rather than onto zeros.

import { blobId, objectPath, sha256Hex, OBJECT_PREFIX } from "./objectid.js";
import { dirtyChunks, chunkExtent, chunkCount } from "./chunker.js";
import * as manifestModule from "./manifest.js";
import { plaintextCipher, positionAad, AAD_INDEX, MANIFEST_MAC } from "./crypto.js";
import { Governor } from "./governor.js";

/** Where objectPath() puts chunk objects in a commit's tree. */
const OBJECTS_DIR = objectPath("0".repeat(40)).split("/")[0] + "/";

/**
 * Whether a host's refusal means another writer moved the reference first.
 * One spelling per host, each measured rather than read off documentation;
 * the contention probe uses the same test, so it and the engine agree.
 */
export function isLostRace(err) {
  if (!err) return false;
  const m = err.message || "";
  // GitHub answers 422 to any validation failure, a tree naming a missing
  // object as much as a stale parent, so the status alone says nothing. Its
  // adapter marks a 422 from the reference update, the one step where a
  // refused fast-forward is all that is left to fail; other hosts are
  // recognised by what they say.
  return err.lostRace === true
    || /not a fast forward/i.test(m)
    || /file has changed/i.test(m)
    || /reference does not point to expected object/i.test(m)
    || /sha does not match/i.test(m)
    // Forgejo under simultaneous writers: both pass the sha check, the
    // contents API commits each in a scratch clone and pushes it with the
    // head it started from, and git's ref lock refuses the second push as
    // 403 PushRejected "cannot lock ref ...: is at X but expected Y".
    // Measured on Codeberg on 2026-09-23. Only the stale-head form is a lost
    // race; a ref lock refused for any other reason is not.
    || /cannot lock ref [^\n]*is at [0-9a-f]{7,40} but expected [0-9a-f]{7,40}/i.test(m);
}

/** Whether a chunk is all zeros, which on a blank base is what "absent" means. */
export function isZeroChunk(bytes) {
  // A Uint32Array view must start on a word boundary, and a chunk sliced out
  // of a larger buffer need not: the bytes before the first boundary and after
  // the last whole word are read one at a time.
  const lead = (4 - (bytes.byteOffset & 3)) & 3;
  if (bytes.byteLength < lead + 4) return bytes.every((b) => b === 0);
  for (let i = 0; i < lead; i++) if (bytes[i] !== 0) return false;
  const words = new Uint32Array(bytes.buffer, bytes.byteOffset + lead, (bytes.byteLength - lead) >>> 2);
  for (let i = 0; i < words.length; i++) if (words[i] !== 0) return false;
  for (let i = lead + words.length * 4; i < bytes.byteLength; i++) if (bytes[i] !== 0) return false;
  return true;
}

function sameBytes(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

export class ConflictError extends Error {
  constructor(message, details) {
    super(message);
    this.name = "ConflictError";
    Object.assign(this, details);
  }
}

export class Machine {
  /**
   * @param {Object} options
   * @param {import("../host/adapter.js").Host} options.host
   * @param {import("../device/memory.js").Device} options.device
   * @param {string} options.branch
   * @param {Object} [options.cipher] from deriveCipher(), or omitted for plaintext
   * @param {Governor} [options.governor]
   * @param {import("./lease.js").Lease} [options.lease] when given, sync()
   *   refuses without it; one tab holds the machine
   * @param {(event: Object) => void} [options.onEvent]
   * @param {boolean} [options.acceptUnauthenticatedManifest] attach to an
   *   encrypted machine whose manifest carries no MAC, as one written before
   *   manifests were authenticated does; its next sync adds one
   */
  constructor({ host, device, branch, cipher, governor, lease, onEvent, cache = null, acceptUnauthenticatedManifest = false }) {
    this.acceptUnauthenticatedManifest = acceptUnauthenticatedManifest;
    this._carried = [];
    this.host = host;
    /** This browser's copy of chunk objects (src/core/objectcache.js), or null. */
    this.cache = cache;
    this.device = device;
    this.branch = branch;
    this.lease = lease || null;
    this.cipher = cipher || plaintextCipher;
    this.governor = governor || new Governor();
    this.onEvent = onEvent || (() => {});
    if (!host.governor) host.governor = this.governor;

    this.manifest = null;
    this.head = null;
    /**
     * The commit this machine last wrote the manifest at, for a host whose
     * update lock is a per-file "last commit that touched this file" (GitLab's
     * last_commit_id). null after load(): the branch head may be another
     * lane's commit, which carried the manifest without writing it, and
     * naming that head would be refused as a stale file.
     */
    this._manifestCommit = null;
    /** Whether load() found an existing machine, and whether it was put back. */
    this._attachedExisting = false;
    this._hydrated = false;
    /** Object ids the repository is known to hold, so P4 costs nothing. */
    this.known = new Set();
    /**
     * Object ids the branch's tree holds as files, from the last listing or
     * the last commit. A batch-commit host builds each commit on the previous
     * tree, so the engine names what to delete: without that the tree keeps
     * every object ever written, and the listing restore pays for grows with
     * history rather than with the live set.
     */
    this._treeIds = new Set();
    /**
     * Chunks another writer changed that this device has not seen, left by a
     * rebase. A write to one of them would be committed over theirs with
     * nothing left to detect it, so sync() refuses until they are hydrated.
     */
    this._stale = new Set();
    /**
     * An epoch this branch refused for overlapping another writer's. It stays
     * refused here, without a request, until fork() or abandonEpoch().
     */
    this._conflict = null;
    /**
     * What the last attempt that failed without a refusal would have
     * published. The failure may have come after the host moved the
     * reference, with only the reply lost; _resolveConflict then recognises
     * the head as this device's own commit rather than another writer's.
     */
    this._inDoubt = null;
    /**
     * The chunks a failed attempt prepared, by index, kept under encryption
     * only. A retry reuses a ciphertext whose plaintext has not changed, since
     * a fresh nonce would make it a new object and orphan the one sent.
     */
    this._attempt = null;
    /**
     * The parent a 422 disproved while a conflict replay is in flight, so the
     * replay's ref reads can tell lag from news; see _settledRef.
     */
    this._staleParent = null;
  }

  get chunkSize() { return this.manifest.chunkSize; }

  /**
   * Attach to an existing machine, or start a new one.
   *
   * @param {{ref: Object, entries: Array, manifest: Object}} [attached] the
   *   branch's ref, tree entries and parsed manifest, already read -- what
   *   boot reads to learn the geometry before the device exists. Attaching
   *   again would fetch the same three things a second time.
   * @returns {Promise<{existing: boolean}>}
   */
  async load({ diskSize, chunkSize, base, baseIsBlank, baseId = null, machineId,
               attached = null, projectOnly = false } = {}) {
    const ref = attached ? attached.ref : await this._settledRef();
    // A branch the project lane made, with project files and no machine yet
    // (a new project opened without one, app/tex.js): this machine starts
    // fresh, as on a branch that does not exist, and its first commit lands
    // on the branch's head carrying those files (_branchCarry()). Only when
    // the caller says the branch holds nothing else (`projectOnly`): a
    // branch of anything else is no machine to make.
    if (ref && projectOnly) {
      const entries = attached ? attached.entries : await this.host.readTree(ref.tree);
      if (entries.some((e) => e.path === manifestModule.MANIFEST_PATH)) {
        throw new Error(`${this.branch} has a machine already`);
      }
    }
    if (!ref || projectOnly) {
      if (!diskSize || !chunkSize || !base) {
        throw new Error(
          `branch ${this.branch} does not exist; pass diskSize, chunkSize and base to create it`
        );
      }
      this.manifest = manifestModule.create({
        diskSize, chunkSize, base, baseIsBlank, baseId,
        // Position-bound from the start; see positionAad.
        encryption: this.cipher.saltHex ? { salt: this.cipher.saltHex, aad: AAD_INDEX, mac: MANIFEST_MAC } : null,
        machine: machineId || null
      });
      this.head = null;
      // The head this machine's first commit parents on (a merging host has
      // no tree read to find it by; _branchCarry()).
      this._projectHead = ref ? ref.commit : null;
      return { existing: false, projectOnly: !!ref };
    }

    // Re-attaching after the head moved makes whatever the device holds an
    // older state of the machine; it has to be put back before it can be
    // committed from, exactly as on a first attach.
    const moved = this.head !== null && ref.commit !== this.head;
    const before = moved ? this.manifest : null;
    const entries = attached ? attached.entries : await this.host.readTree(ref.tree);
    const manifestEntry = entries.find((e) => e.path === manifestModule.MANIFEST_PATH);
    if (!manifestEntry) throw new Error(`commit ${ref.commit} has no manifest`);
    const manifest = attached
      ? attached.manifest
      : manifestModule.parse(await this.host.readObject(manifestEntry.id));
    // Checked before anything is adopted, so a refused attach leaves this
    // machine as it was.
    checkCipher(manifest, this.cipher);
    await checkManifestMac(manifest, this.cipher, this.acceptUnauthenticatedManifest);
    if (moved) {
      this._hydrated = false;
      // A head moved by another machine writer names another manifest, and the
      // digest pinned for ours no longer describes the branch; snapshot() must
      // not keep naming the older machine. A head the project lane moved
      // carries our manifest unchanged, and its digest still holds.
      if (manifestEntry.id !== this._manifestObjectId) this._manifestDigest = null;
    }
    this.head = ref.commit;
    // The head is not necessarily a commit this machine wrote: the project
    // lane moves the same branch and carries the manifest unchanged. Until
    // this machine commits, the manifest's own last commit is unknown here.
    this._manifestCommit = null;
    this._manifestObjectId = manifestEntry.id;
    this.manifest = manifest;
    // Every chunk the branch now holds differently from the state this device
    // was last in step with is not on the device, and that includes a chunk
    // another writer zeroed, which is absent rather than different. Hydration
    // puts each one back, zeros included. Without this a full hydrate left a
    // zeroed chunk holding this device's old bytes, and after a refused
    // overlap the carried epoch then re-committed them over the deletion.
    if (before) {
      for (const i of new Set([...Object.keys(before.chunks), ...Object.keys(this.manifest.chunks)])) {
        if (before.chunks[i] !== this.manifest.chunks[i]) this._stale.add(Number(i));
      }
    }

    // Attaching to an existing machine takes its geometry from the manifest and
    // ignores whatever the caller asked for, so a device built to a different
    // size is a silent corruption: chunks would be hashed from the wrong extent,
    // and reads past the smaller device would be clamped or refused. Refuse the
    // attach instead, and say what the machine actually is.
    if (this.device && this.device.diskSize !== this.manifest.diskSize) {
      throw new Error(
        `${this.branch} is a ${fmtMb(this.manifest.diskSize)} machine with ` +
        `${fmtKb(this.manifest.chunkSize)} chunks, but the device given to it is ` +
        `${fmtMb(this.device.diskSize)}. Attach a device built to the machine's own ` +
        `geometry; the manifest is the authority once a branch exists.`
      );
    }

    // Everything reachable from this commit is already in the repository, which
    // is the whole of the dedup probe: no round trip needed to know it.
    for (const entry of entries) this.known.add(entry.id);
    this._treeIds = new Set(entries.filter((e) => e.path.startsWith(OBJECTS_DIR)).map((e) => e.id));
    this._attachedExisting = true;
    return { existing: true, chunks: manifestModule.indices(this.manifest).length };
  }

  /**
   * Put the machine's state back onto the device.
   *
   * Attaching to a branch reads its manifest; it does not touch the disk. A
   * device created from the base image is therefore blank, and a guest booted
   * against it sees an empty machine no matter what the repository holds. This
   * is the step that makes a reboot show the user's files.
   *
   * Only the chunks the manifest names are fetched. Everything else already
   * comes from the base image the device reads through, so a machine that has
   * written 1 MB costs 1 MB to put back, not the size of the disk.
   *
   * Must run before capture is armed. It writes through writeRaw for that
   * reason: hydration is not the guest's work and must never be re-uploaded.
   *
   * Chunks are independent, so up to `concurrency` are in flight at once,
   * and an object two positions share is fetched once. `indices` limits the
   * work to some of the manifest's chunks, which is how the chunks a rebase
   * left stale (see staleChunks) are brought onto a running device; the
   * device is then only declared hydrated by a full pass.
   */
  async hydrate({ onProgress = () => {}, concurrency = 8, indices = null } = {}) {
    if (!this.manifest) throw new Error("load() before hydrate()");
    if (typeof this.device.writeRaw !== "function") {
      throw new Error(
        "this device cannot be hydrated: it has no writeRaw. Without it a machine " +
        "can be committed but never put back."
      );
    }

    const all = manifestModule.indices(this.manifest);
    const wanted = indices ? all.filter((i) => indices.includes(i)) : all;
    // An index asked for, or known stale, that the manifest no longer names
    // was zeroed by another writer: on a blank base absence is zeros, and
    // putting zeros on the device is what makes it current there. A full
    // hydrate needs this as much as a partial one; a chunk nobody else
    // changed is left alone, since it is either unwritten or this device's own
    // unsynced work.
    const absent = (indices || [...this._stale])
      .filter((i) => !(String(i) in this.manifest.chunks));
    if (absent.length && !this.manifest.baseIsBlank) {
      throw new Error(
        `chunk${absent.length === 1 ? "" : "s"} ${absent.join(", ")} ${absent.length === 1 ? "is" : "are"} ` +
        `not in the manifest and the base is not blank, so there is nothing to put back there`
      );
    }
    let applied = 0;
    let cached = 0;
    const inFlight = new Map();
    // This browser's copy first (src/core/objectcache.js): a hit is already
    // checked against its id, and costs no request. What the host sends is
    // kept once the chunk has passed verifyChunk below.
    const fromHost = new Set();
    const fetchObject = (id) => {
      if (!inFlight.has(id)) {
        inFlight.set(id, (async () => {
          const hit = this.cache ? await this.cache.get(id) : null;
          if (hit) { cached++; return hit; }
          fromHost.add(id);
          return this.host.readObject(id);
        })());
      }
      return inFlight.get(id);
    };
    const kept = new Set();
    let next = 0;
    const worker = async () => {
      for (;;) {
        const at = next++;
        if (at >= wanted.length) return;
        const index = wanted[at];
        const id = this.manifest.chunks[String(index)];
        const stored = await fetchObject(id);
        await verifyChunk(stored, this.manifest, index, id, manifestModule.requiresDigests(this.manifest));
        if (this.cache && fromHost.has(id) && !kept.has(id)) { kept.add(id); this.cache.put(id, stored); }
        const plaintext = await this.cipher.decrypt(stored, positionAad(this.manifest.encryption, index));
        const { offset, length } = chunkExtent(index, this.chunkSize, this.manifest.diskSize);
        await this.device.writeRaw(offset, plaintext.subarray(0, length));
        this._stale.delete(index);
        applied++;
        onProgress({ applied, total: wanted.length + absent.length, cached });
      }
    };
    const width = Math.max(1, Math.min(Math.floor(concurrency) || 1, wanted.length || 1));
    await Promise.all(Array.from({ length: width }, worker));
    for (const index of absent) {
      const { offset, length } = chunkExtent(index, this.chunkSize, this.manifest.diskSize);
      await this.device.writeRaw(offset, new Uint8Array(length));
      this._stale.delete(index);
      applied++;
      onProgress({ applied, total: wanted.length + absent.length, cached });
    }
    // What this machine uses is what the cache keeps longest. Not awaited: the
    // bookkeeping must not hold the boot that is waiting on this hydration.
    if (this.cache) {
      const used = [...inFlight.keys()];
      this.cache.touch(used).then(() => this.cache.trim());
    }

    if (!indices) {
      // The device now holds the branch's state: a chunk the manifest no
      // longer names is free space on a blank base, and an epoch this branch
      // refused now differs from it only where this device's own later writes
      // do, so the refusal is resolved in the branch's favour. The carried
      // epoch stays and re-commits identical bytes where they overlapped.
      this._stale.clear();
      this._conflict = null;
      this._hydrated = true;
    }
    this.onEvent({ type: "hydrated", chunks: applied, cached, partial: !!indices });
    return { chunks: applied, cached, fetched: fromHost.size };
  }

  /**
   * Declare the device already carries this machine's state, for a caller that
   * built the disk itself rather than hydrating in place.
   */
  markHydrated() { this._hydrated = true; this._stale.clear(); }

  /** Chunks another writer changed that this device has not seen, ascending. */
  get staleChunks() { return [...this._stale].sort((a, b) => a - b); }

  /**
   * Carry a refused epoch to a new branch, where it can land.
   *
   * Two writers who changed the same chunks hold two filesystem states, and
   * the only honest resolution keeps both: the branch stays with the writer
   * who landed, and this one's epoch goes onto a branch forked from the last
   * commit this device was synced against. The next sync() lands it there.
   */
  async fork(branch) {
    if (!branch || branch === this.branch) {
      throw new Error(`fork needs a branch name other than ${this.branch}`);
    }
    if (this.head === null) {
      throw new Error(`${this.branch} has never been committed, so there is nothing to fork from`);
    }
    if (typeof this.host.createBranch !== "function") {
      throw new Error(`${this.host.constructor.name} cannot create a branch from a commit`);
    }
    await this.host.createBranch(branch, this.head);
    const from = this.branch;
    this.branch = branch;
    this._conflict = null;
    this.onEvent({ type: "forked", from, branch, commit: this.head });
    return { from, branch, commit: this.head };
  }

  /**
   * Drop the epoch a refused or failed sync carried, and the refusal with it.
   *
   * The writes stay on the device, so a caller that keeps using it must put
   * the branch's state back first; this is for one that will rebuild or
   * discard the device, such as a harness starting a fresh round.
   */
  abandonEpoch() {
    const dropped = this._carried.length;
    this._carried = [];
    this._conflict = null;
    this._attempt = null;
    return { ranges: dropped };
  }

  /**
   * Name the machine's current state so it can be booted later by that name.
   *
   * This needs nothing from the sync protocol. A commit already describes the
   * whole disk, so a snapshot is a reference that never moves, and it costs one
   * request and no storage. What it buys is the difference between "the machine
   * as it was for the experiment in Section V" being a sentence and being
   * something a reader can boot.
   */
  /**
   * The SHA-256 digest of this machine's committed manifest.
   *
   * Recorded out of band, it is a root of trust that does not run through a
   * SHA-1 object: restore checks the manifest against it, and the manifest
   * carries a digest for every chunk. It also pins freshness, since an older
   * commit carries an older manifest and so a different digest.
   */
  get manifestDigest() { return this._manifestDigest || null; }

  async snapshot(name) {
    if (!this.head) {
      throw new Error(
        `${this.branch} has no commit to name yet. Sync first; a snapshot points ` +
        `at a state, and this machine does not have one in the repository.`
      );
    }
    if (typeof this.host.createRef !== "function") {
      throw new Error("this host cannot create a reference, so it cannot name a state");
    }
    if (!/^[A-Za-z0-9._-]+$/.test(name || "")) {
      throw new Error(`"${name}" is not usable as a reference name`);
    }
    const ref = await this.host.createRef(`refs/tags/${name}`, this.head);
    this.onEvent({ type: "snapshot", name, commit: this.head });
    // The digest travels with the name because a name alone is only as
    // trustworthy as the host resolving it.
    return { name, commit: this.head, ref, manifestDigest: this.manifestDigest };
  }

  /**
   * One sync. Returns what it cost, which is the shape the evaluation reports.
   */
  /**
   * @param {Object} [options]
   * @param {string} [options.message]
   * @param {boolean|number} [options.retryOnConflict]  how many times a lost
   *   race may be rebased before the sync gives up: `true` is one, the
   *   policy the paper evaluates as Algorithm 3; a number bounds it; `false`
   *   surfaces the first refusal.
   * @param {() => void} [options.onCaptured]  called once the device has
   *   been read for the last time this sync: after the dirty chunks (or a
   *   finding that there are none), before encryption, uploads and the
   *   commit. Nothing later reads the device -- the commit and the conflict
   *   path work from what was read -- so a caller holding the guest still
   *   for the sync can let it go here, and what the guest writes from then
   *   on is the next epoch's. The page held its guest through every upload
   *   and ref retry, and a compile clicked meanwhile sat at "waiting for the
   *   machine" for as long as the network took.
   * @param {(progress: {done: number, total: number}) => void} [options.onUpload]
   *   the chunks going up, as the host's commit() reports them: an install's
   *   sync is a minute or more of uploads, and the page says how far it is.
   */
  async sync({ message, retryOnConflict = true, onCaptured = () => {}, onUpload = null } = {}) {
    this._onUpload = onUpload;
    try {
      return await this._sync({ message, retryOnConflict, onCaptured });
    } finally {
      this._onUpload = null;
    }
  }

  async _sync({ message, retryOnConflict, onCaptured }) {
    const started = Date.now();
    const requestsBefore = this.host.requestCount;

    // A machine that is held is held by one writer. The conflict path settles
    // two writes that meet; it cannot settle two tabs that each believe they
    // own this machine, because both of their commits are correct and only one
    // of their disks is. Optional: a machine with no lease behaves as before.
    if (this.lease) await this.lease.assertHeld();

    // Committing from a device that was never hydrated would write blank-derived
    // chunks over a real machine, while the manifest kept the old ids for every
    // untouched index. The result restores as a mix of two disks, so refuse.
    if (this._attachedExisting && !this._hydrated) {
      throw new Error(
        `${this.branch} holds a machine that has not been put back onto this device. ` +
        `Call hydrate() before syncing, or markHydrated() if the device was built ` +
        `from that state already. Syncing now would commit a blank disk over it.`
      );
    }

    // An epoch this branch refused stays refused. Its parent is the commit it
    // was prepared against, so the host would refuse it again; answering here
    // saves the request and keeps the epoch for fork().
    if (this._conflict && this._conflict.branch === this.branch) {
      const { overlappingChunks, theirHead } = this._conflict;
      throw new ConflictError(
        `${this.branch} refused this epoch: another writer changed ${overlappingChunks.length} ` +
        `of the same chunks. Syncing it here again would commit over their work; fork() ` +
        `carries it to a new branch, abandonEpoch() drops it.`,
        { branch: this.branch, overlappingChunks, head: theirHead }
      );
    }

    // P1 Quiesce. The flush is not hygiene. A guest that has written a file but
    // not flushed has produced zero disk writes, so sealing first would commit a
    // machine missing the user's most recent work.
    await this.device.flush();
    // A sync that was refused or lost its race has already sealed its epoch,
    // and the device will not hand those ranges out again. They are carried
    // here until a commit lands, so a failed sync loses nothing and the next
    // one commits what the guest actually wrote.
    const sealed = [...this._carried, ...this.device.seal()];
    // Kept until a commit (or the nothing-dirty exit) lands. Everything below
    // -- reading a chunk, hashing it, encrypting it, the caller's onCaptured --
    // can throw, and the device has already given these ranges up; clearing
    // here would make that failure lose the epoch silently.
    this._carried = sealed;

    // P2 Snapshot, P3 chunk and hash.
    const indices = dirtyChunks(sealed, this.chunkSize, this.manifest.diskSize);

    // A rebase adopted another writer's chunks into the manifest without
    // putting them on this device. A write to one of them is an overlap the
    // reference can no longer detect, since the parent is current, so it is
    // refused here instead, with the epoch kept.
    const stale = indices.filter((i) => this._stale.has(i));
    if (stale.length) {
      this._carried = sealed;
      throw new ConflictError(
        `${stale.length} chunk${stale.length === 1 ? "" : "s"} in this epoch ${stale.length === 1 ? "was" : "were"} ` +
        `changed by another writer and never put onto this device. Hydrate them ` +
        `(hydrate({ indices: staleChunks })), reboot from ${this.branch}, or fork.`,
        { branch: this.branch, overlappingChunks: stale, head: this.head, stale: true }
      );
    }

    // A machine that has never been committed must be written out even with
    // nothing dirty. load() creates the manifest in memory only, so until this
    // commit lands the branch does not exist, and the disk geometry, the base
    // image and the encryption salt live nowhere but this tab. Skipping here
    // would lose a machine the user was told they had.
    const establishing = this.head === null;

    if (indices.length === 0 && !establishing) {
      onCaptured();
      this._carried = [];
      this.onEvent({ type: "sync-skipped", reason: "nothing dirty" });
      return {
        commit: this.head, chunks: 0, uploaded: 0, reused: 0,
        requests: 0, bytesUploaded: 0, seconds: 0, skipped: true
      };
    }

    // P3: read every dirty chunk back through the device, so the base image
    // is merged in (a local shadow initialised to zeros is correct only for a
    // blank base), and read them all before any hashing or upload, so the
    // window in which the guest can write under the read loop is as short as
    // the reads. The guest is not stopped: a chunk it writes during the loop
    // is read once more, so every chunk in the commit is at least the whole
    // of some write to it, though the commit is not a point-in-time image of
    // the disk; with the guest at an idle prompt, which the flush requires,
    // the two coincide.
    const plaintexts = new Map();
    for (const index of indices) {
      plaintexts.set(index, await this.device.readChunk(index, this.chunkSize));
    }
    if (typeof this.device.pending === "function") {
      const late = new Set(dirtyChunks(this.device.pending(), this.chunkSize, this.manifest.diskSize));
      for (const index of indices) {
        if (late.has(index)) plaintexts.set(index, await this.device.readChunk(index, this.chunkSize));
      }
    }
    onCaptured();

    const prepared = [];
    const zeroed = [];
    for (const index of indices) {
      const plaintext = plaintexts.get(index);
      plaintexts.delete(index);
      // On a blank base a chunk the guest has zeroed is what an unwritten one
      // is, so it is represented the same way: by absence. Free space costs no
      // object and no ciphertext, which is what lets every stored chunk carry
      // a random nonce without giving up the one deduplication there was.
      if (this.manifest.baseIsBlank && isZeroChunk(plaintext)) { zeroed.push(index); continue; }
      const aad = positionAad(this.manifest.encryption, index);
      // A retry under encryption: the failed attempt's ciphertext still holds
      // this plaintext, so it is sent again rather than re-encrypted. Measured:
      // re-encrypting orphaned every object a failed attempt had uploaded.
      const earlier = this._attempt && this._attempt.get(index);
      if (earlier && sameBytes(await this.cipher.decrypt(earlier.bytes, aad), plaintext)) {
        prepared.push(earlier);
        continue;
      }
      const stored = await this.cipher.encrypt(plaintext, aad);
      // The git object id addresses the chunk; the digest is what proves the
      // bytes at that address are the ones we put there.
      prepared.push({
        index,
        bytes: stored,
        id: await blobId(stored),
        digest: await sha256Hex(stored)
      });
    }

    // P4 Dedup probe, entirely local.
    const fresh = [];
    const seenThisSync = new Set();
    let reused = 0;
    for (const chunk of prepared) {
      if (this.known.has(chunk.id) || seenThisSync.has(chunk.id)) { reused++; continue; }
      seenThisSync.add(chunk.id);
      fresh.push(chunk);
    }

    let result;
    try {
      result = await this._commit({
        fresh, prepared, zeroed,
        message: message || (establishing && indices.length === 0
          ? `create machine on ${this.branch}`
          : `sync ${this.manifest.sync + 1}: ${indices.length} chunks`),
        retryOnConflict
      });
    } catch (err) {
      if (this.cipher !== plaintextCipher) this._attempt = new Map(prepared.map((c) => [c.index, c]));
      throw err;
    }
    this._attempt = null;
    // The commit landed: the ranges it captured are on the branch now.
    this._carried = [];

    const bytesUploaded = fresh.reduce((sum, c) => sum + c.bytes.length, 0);
    return {
      commit: result.commit,
      chunks: indices.length,
      uploaded: fresh.length,
      reused,
      bytesUploaded,
      requests: this.host.requestCount - requestsBefore,
      seconds: (Date.now() - started) / 1000,
      skipped: false,
      // How many lost races this sync rebased over, and the chunks those
      // writers changed that this device has still not seen.
      rebased: result.rebased || 0,
      staleChunks: this.staleChunks
    };
  }

  /**
   * The branch's ref, once the API admits what a failed update proved.
   *
   * A 422 from the fast-forward check means the head is not the parent that
   * commit used. A resolve that still names it is therefore the read lagging
   * a write -- GitHub's ref reads are eventually consistent, and this lane's
   * reads follow writes of its own: the project lane commits moments after a
   * machine commit at boot, and the retry after a conflict re-reads seconds
   * after the 422. Ask again until the answer changes; a real conflict
   * changes on the first ask, so waiting is only ever spent on the lag. The
   * fast path costs exactly the old resolve -- with no disproved parent
   * there is nothing to settle against.
   */
  async _settledRef(attempts = 10, waitMs = 300) {
    for (let i = 0; ; i++) {
      const ref = await this.host.resolveRef(this.branch);
      if (this._staleParent === null ||
          (ref ? ref.commit : null) !== this._staleParent || i >= attempts) {
        return ref;
      }
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }

  /**
   * The branch as it stands: the parent to commit on, and the entries that are
   * not this machine's, as skipUpload references.
   *
   * On a host whose commit replaces the tree with exactly the files given,
   * both come from reading the branch. The entries: the machine's own files
   * are the manifest and the objects directory, and everything else belongs to
   * another lane -- the project layer's readable sources -- which a commit
   * that did not name them would delete, the same way the project lane once
   * deleted this machine's manifest. The parent: the project lane commits to
   * this branch too, so the head it moved is where this commit belongs, and
   * standing on the remembered head instead made every sync after a save race
   * the fast-forward check and replay through the conflict path.
   *
   * Following the current head is safe exactly while its manifest is the one
   * this machine last wrote. Any other change to the machine layer is another
   * writer's work, and then the commit is left standing on the remembered
   * parent so the host's fast-forward check rejects it and the conflict path
   * can decide whether the two histories combine. Costs two requests for the
   * ref and one for the tree on GitHub; the batch hosts inherit the tree, so
   * they are asked for nothing and keep committing onto the remembered head.
   */
  async _branchCarry() {
    const capabilities = this.host.constructor && this.host.constructor.capabilities;
    if (!(capabilities && capabilities.replaceTree)) {
      // A machine made on a project's branch: its first commit goes on that head.
      return { parent: this.head ?? this._projectHead ?? null, foreign: [] };
    }
    const ref = await this._settledRef();
    if (!ref) return { parent: this.head, foreign: [] };

    const foreign = [];
    let manifestId = null;
    for (const entry of await this.host.readTree(ref.tree)) {
      if (entry.path === manifestModule.MANIFEST_PATH) {
        manifestId = entry.id;
      } else if (!entry.path.startsWith(OBJECT_PREFIX)) {
        foreign.push({
          path: entry.path, bytes: new Uint8Array(0), id: entry.id, skipUpload: true
        });
      }
    }
    const movedByOtherLane = manifestId !== null && manifestId === this._manifestObjectId;
    // A branch with no manifest at all has no machine writer to lose writes
    // to: only the project lane has written it (a new project made without
    // its machine). This machine's first commit follows its head and carries
    // its files. Not "always follow the head": a manifest that is not ours
    // is another machine, and that is still the conflict path's to decide.
    const noMachineYet = manifestId === null && this.head === null;
    return { parent: movedByOtherLane || noMachineYet ? ref.commit : this.head, foreign };
  }

  async _commit({ fresh, prepared, zeroed = [], message, retryOnConflict }) {
    // The manifest is cumulative: every chunk the disk needs, not only this
    // epoch's. That is what keeps restore cost constant in machine age.
    const next = { ...this.manifest, chunks: { ...this.manifest.chunks } };
    next.digests = { ...(this.manifest.digests || {}) };
    for (const chunk of prepared) {
      next.chunks[String(chunk.index)] = chunk.id;
      next.digests[String(chunk.index)] = chunk.digest;
    }
    for (const index of zeroed) {
      delete next.chunks[String(index)];
      delete next.digests[String(index)];
    }
    next.sync = this.manifest.sync + 1;
    await this._authenticate(next);

    const manifestBytes = manifestModule.serialize(next);
    // Digested here because this is the only place the exact committed bytes
    // exist. Recomputing it later would mean fetching the object back and
    // trusting the address we fetched it by, which is the thing being avoided.
    const manifestDigest = await sha256Hex(manifestBytes);
    const nextIds = new Set(Object.values(next.chunks));
    const freshIds = new Set(fresh.map((c) => c.id));
    const files = fresh.map((chunk) => ({
      path: objectPath(chunk.id), bytes: chunk.bytes, id: chunk.id, create: true
    }));
    // Objects already in the repository still belong in the tree, referenced
    // rather than re-uploaded. A batch-commit host needs each one as a file in
    // its tree: one the tree no longer holds is put back when this epoch has
    // its bytes, and otherwise stays in the repository, where restore reads it
    // by id.
    const bytesById = new Map(prepared.map((c) => [c.id, c.bytes]));
    // Whether the tree this commit builds on already has every object it
    // carries without bytes: then a host may apply the new ones and the
    // removals onto the parent instead of naming the whole tree (GitHub's
    // chain of GraphQL commits for a large sync, _commitInParts()). One it
    // lacks and has no bytes for could only be named by id.
    let incremental = true;
    for (const id of nextIds) {
      if (freshIds.has(id)) continue;
      if (!this._treeIds.has(id) && !bytesById.has(id)) incremental = false;
      const back = !this._treeIds.has(id) && bytesById.has(id);
      files.push({
        path: objectPath(id), bytes: back ? bytesById.get(id) : new Uint8Array(0), id,
        skipUpload: true, create: back
      });
    }
    // Objects the tree holds that this commit's manifest no longer names.
    const removed = [...this._treeIds].filter((id) => !nextIds.has(id))
      .map((id) => ({ path: objectPath(id), id }));
    // Another lane's entries live on this branch too, and a replacing tree
    // keeps only what the list names. The manifest stays the last file, which
    // is the batch hosts' cue for which commit carries the machine's state.
    const { parent, foreign } = await this._branchCarry();
    files.push(...foreign);
    files.push({
      path: manifestModule.MANIFEST_PATH,
      bytes: manifestBytes,
      id: await blobId(manifestBytes),
      replaces: this._manifestObjectId,
      // The commit this machine last wrote the manifest at, which is what a
      // host with a per-file lock must be given: the branch head is not that
      // commit when the project lane moved it, and GitLab refuses a stale
      // value. null until this machine has committed on this attachment, so
      // the first sync after a boot omits the lock rather than lying.
      lastCommit: this._manifestCommit
    });

    try {
      // P5, P6, P7 all happen inside the host adapter, because how they divide
      // is the one thing that differs between hosts.
      const committed = await this.host.commit({
        branch: this.branch, message, files, removed,
        parent, branchExists: parent !== null,
        // A chain's commits before the last, in the machine lane's own words
        // (`sync N: `), so every head of it reads as this lane's.
        incremental, partMessage: (part, parts) => `sync ${next.sync}: part ${part} of ${parts}`,
        // The chunks going up, for a caller that shows a large sync's progress
        // (sync()'s onUpload); a conflict's replay reports its own upload.
        ...(this._onUpload ? { onUpload: this._onUpload } : {})
      });

      // P8 Prune.
      this._inDoubt = null;
      this.manifest = next;
      this.head = committed.commit;
      this._manifestCommit = committed.commit;
      this._treeIds = nextIds;
      this._manifestObjectId = files[files.length - 1].id;
      // Only after the commit succeeded. A digest for a manifest the host
      // rejected would name a state that does not exist.
      this._manifestDigest = manifestDigest;
      for (const chunk of fresh) this.known.add(chunk.id);
      this.known.add(this._manifestObjectId);
      // The chunks this sync wrote are this browser's copy too; with the rest
      // kept by the hydration and the syncs before it, the next boot of the
      // branch here has nothing to fetch. Only now that the host took them,
      // and not awaited: a sync is not slowed by bookkeeping.
      if (this.cache && prepared.length) {
        Promise.all(prepared.map((chunk) => this.cache.put(chunk.id, chunk.bytes))).then(() => this.cache.trim());
      }
      return committed;
    } catch (err) {
      // GitHub says 422 or "not a fast forward"; GitLab's per-file lock says
      // 400 "The file has changed", and under simultaneous commits GitLab's
      // own reference check says 400 "reference does not point to expected
      // object"; Forgejo's says 409 "sha does not match" to a writer already
      // stale, and 403 "cannot lock ref ... but expected" to one that went
      // stale while its commit was being made. All mean another
      // writer moved first, and all take the same conflict path. Each was
      // measured, not read off documentation.
      const lost = isLostRace(err);
      // Anything but a refusal leaves open whether the reference moved: a
      // dropped connection or a server error on the update itself can come
      // after the host applied it. Remember what would then be at the head.
      if (!lost) {
        this._inDoubt = {
          manifest: next, manifestObjectId: files[files.length - 1].id, manifestDigest,
          fresh: fresh.map((c) => c.id)
        };
      }
      const budget = retryOnConflict === true ? 1 : Number(retryOnConflict) || 0;
      // A first commit has no parent and so no race to lose: a refusal there is
      // the service objecting to the commit itself, and rebasing onto a branch
      // that does not exist would only bury it.
      if (!lost || budget <= 0 || this.head === null) throw err;
      // The 422 proved the head is not `parent`; the replay's reads must not
      // answer `parent` again. That is what _settledRef is for.
      this._staleParent = parent;
      try {
        return await this._resolveConflict({ fresh, prepared, zeroed, message, budget });
      } finally {
        this._staleParent = null;
      }
    }
  }

  /**
   * Another writer moved the reference first. If the two epochs touched
   * disjoint chunks the histories can be combined; if they overlap they cannot,
   * because two divergent filesystem states do not merge.
   */
  async _resolveConflict({ fresh, prepared, zeroed = [], message, budget = 1 }) {
    this.onEvent({ type: "conflict-detected", branch: this.branch });

    // The state this epoch was prepared against, kept whole so a refusal can
    // put it back. The reload below is the engine's, not the caller's: it
    // says nothing about whether the device holds this machine.
    const previous = this.manifest;
    const previousHead = this.head;
    const previousManifestId = this._manifestObjectId;
    const previousDigest = this._manifestDigest;
    const previousStale = new Set(this._stale);
    const attached = this._attachedExisting;
    const hydrated = this._hydrated;
    const ours = new Set([...prepared.map((c) => String(c.index)), ...zeroed.map(String)]);
    await this.load();
    this._attachedExisting = attached;
    this._hydrated = hydrated;
    const theirs = this.manifest;
    const theirHead = this.head;

    // The head may be this device's own commit. An attempt that failed
    // without a refusal can have failed after the host moved the reference;
    // the head then names the very manifest that attempt built. Measured by
    // failing the reply rather than the update: taken for another writer's,
    // it refused the epoch and left the branch stuck behind its own work.
    const doubt = this._inDoubt;
    this._inDoubt = null;
    let base = previous;
    if (doubt && this._manifestObjectId === doubt.manifestObjectId) {
      for (const id of doubt.fresh) this.known.add(id);
      this.known.add(doubt.manifestObjectId);
      this._manifestDigest = doubt.manifestDigest;
      // The head is this device's own commit, so it is the commit that wrote
      // the manifest -- the value GitLab's per-file lock needs from here on.
      this._manifestCommit = theirHead;
      // The reload marked as stale the chunks that differ from our parent,
      // and those are this device's own.
      this._stale = previousStale;
      this.onEvent({ type: "conflict-own-commit", branch: this.branch, commit: theirHead });
      const unchanged = prepared.every((c) => theirs.chunks[String(c.index)] === c.id)
        && zeroed.every((i) => !(String(i) in theirs.chunks));
      if (unchanged) return { commit: theirHead, rebased: 0, adopted: true };
      base = doubt.manifest;
    }

    // What they changed since our parent, including chunks they zeroed, which
    // are absent from their manifest rather than different in it.
    const changedByThem = new Set();
    for (const i of new Set([...Object.keys(theirs.chunks), ...Object.keys(base.chunks)])) {
      if (theirs.chunks[i] !== base.chunks[i]) changedByThem.add(i);
    }
    const overlap = [...ours].filter((i) => changedByThem.has(i));

    if (overlap.length > 0) {
      // Back to the state we prepared against. With the old head as parent
      // the host refuses this epoch on every retry, so the refusal holds on
      // this branch until the epoch is forked or abandoned; carried forward
      // as a rebase, it would land over their chunks on the next sync.
      this.manifest = previous;
      this.head = previousHead;
      this._manifestObjectId = previousManifestId;
      this._manifestDigest = previousDigest;
      // The reload marked their chunks stale against a manifest this refusal
      // now puts back; a later reload marks them again against it.
      this._stale = previousStale;
      const overlappingChunks = overlap.map(Number);
      this._conflict = { branch: this.branch, overlappingChunks, theirHead };
      throw new ConflictError(
        `another writer changed ${overlap.length} of the same chunks; ` +
        `these states cannot be merged, fork to a new branch instead`,
        { branch: this.branch, overlappingChunks, head: theirHead }
      );
    }

    // Disjoint: rebase onto them. Their chunks are now in this manifest and
    // not on this device, and a later write to one of them would be committed
    // over theirs with nothing left to detect it, since the parent would be
    // current. Remember them; sync() refuses such a write until they are
    // hydrated. They are remembered whether or not the commit below lands,
    // because the manifest keeps them either way.
    for (const i of changedByThem) this._stale.add(Number(i));
    this.onEvent({
      type: "conflict-rebased", disjointChunks: ours.size, theirChunks: changedByThem.size
    });
    // One rebase spent; whatever budget remains covers a race lost again.
    // Objects our own landed commit already sent are not sent again.
    const unsent = fresh.filter((c) => !this.known.has(c.id));
    const result = await this._commit({ fresh: unsent, prepared, zeroed, message, retryOnConflict: budget - 1 });
    return { ...result, rebased: (result.rebased || 0) + 1 };
  }

  /**
   * Re-baseline: snapshot the whole disk into one commit and drop history.
   *
   * Cost is content, not disk size. A 94%-full 256 MB machine snapshots to 944
   * distinct objects, and at the enforced write rate that is minutes rather than
   * seconds, so this is the one operation a rate limit actually bounds. It is
   * also read bound rather than write bound: reading the disk back is the slow
   * part, and it gets faster as the disk fills, because written chunks are
   * already local while unwritten ones must be fetched from the base.
   */
  async compact({ message } = {}) {
    const caps = this.host.constructor.capabilities;
    if (!caps.orphanCommit) {
      throw new Error(
        `${this.host.constructor.name} cannot create a parentless commit, so history ` +
        `cannot be dropped atomically. Delete and recreate the branch instead.`
      );
    }
    // Compaction commits the whole device and force-moves the reference, so
    // every refusal sync() makes applies here with more at stake: a device
    // that does not hold the machine would replace it with a blank one, and
    // history would not be there to recover it from.
    if (this._attachedExisting && !this._hydrated) {
      throw new Error(
        `${this.branch} holds a machine that has not been put back onto this device; ` +
        `compacting now would replace it with this disk and drop its history.`
      );
    }
    if (this._conflict && this._conflict.branch === this.branch) {
      throw new ConflictError(
        `${this.branch} refused this device's last epoch for overlapping another ` +
        `writer's; compacting would commit it over their work. Fork or abandon it first.`,
        { branch: this.branch, overlappingChunks: this._conflict.overlappingChunks, head: this._conflict.theirHead }
      );
    }
    if (this._stale.size) {
      throw new ConflictError(
        `${this._stale.size} chunk${this._stale.size === 1 ? "" : "s"} another writer changed ` +
        `${this._stale.size === 1 ? "is" : "are"} not on this device; compacting would commit ` +
        `over them. Hydrate them first.`,
        { branch: this.branch, overlappingChunks: this.staleChunks, head: this.head, stale: true }
      );
    }

    const started = Date.now();
    const requestsBefore = this.host.requestCount;
    await this.device.flush();
    // The whole disk goes into this commit, so the open epoch and anything
    // carried from a failed sync are in it by construction; they are kept
    // only for the case where this commit fails.
    const carried = [...this._carried, ...this.device.seal()];
    this._carried = [];

    const total = chunkCount(this.manifest.diskSize, this.chunkSize);
    const chunks = {};
    // Digested afresh: the objects are re-created here, and under a random
    // nonce every one differs from the object the last sync digested.
    const digests = {};
    const byId = new Map();
    for (let index = 0; index < total; index++) {
      const plaintext = await this.device.readChunk(index, this.chunkSize);
      // Free space is absence here too; see sync().
      if (this.manifest.baseIsBlank && isZeroChunk(plaintext)) continue;
      const stored = await this.cipher.encrypt(plaintext, positionAad(this.manifest.encryption, index));
      const id = await blobId(stored);
      chunks[String(index)] = id;
      digests[String(index)] = await sha256Hex(stored);
      if (!byId.has(id)) byId.set(id, stored);
    }
    const readSeconds = (Date.now() - started) / 1000;

    // Every chunk now has a digest, so the manifest takes the current format.
    const next = {
      ...this.manifest, version: manifestModule.MANIFEST_VERSION,
      chunks, digests, sync: this.manifest.sync + 1, compacted: true
    };
    await this._authenticate(next);
    const manifestBytes = manifestModule.serialize(next);
    const manifestDigest = await sha256Hex(manifestBytes);

    const files = [...byId.entries()].map(([id, bytes]) => ({
      path: objectPath(id), bytes, id, skipUpload: this.known.has(id)
    }));
    // An orphan commit still lives on the same branch, so the other lane's
    // entries have to be carried exactly as in an ordinary commit -- read from
    // the branch as it stands, not from the remembered head.
    const { foreign } = await this._branchCarry();
    files.push(...foreign);
    files.push({
      path: manifestModule.MANIFEST_PATH,
      bytes: manifestBytes,
      id: await blobId(manifestBytes)
    });

    // What compaction actually reclaims is objects the old history referenced
    // and the new commit does not: superseded chunk versions and every manifest
    // written along the way. A size difference would undercount, because the
    // snapshot also introduces objects that were never separately known. The
    // other lane's entries ride along in the file list above and stay
    // reachable, so they do not count.
    const carriedForeign = new Set(foreign.map((file) => file.id));
    const nowUnreachable = [...this.known].filter((id) => !byId.has(id) && !carriedForeign.has(id));
    let committed;
    try {
      committed = await this.host.commit({
        branch: this.branch, message: message || `compaction: ${total} chunks, history dropped`,
        files, parent: null, orphan: true, branchExists: this.head !== null,
        // The one move that cannot compare and swap: see the host's commit.
        expectedHead: this.head
      });
    } catch (err) {
      // Nothing landed, and the device will not hand these ranges out again.
      this._carried = carried;
      if (err && err.moved) {
        throw new ConflictError(
          `another writer synced to ${this.branch} since this device last loaded it; ` +
          `compacting would discard their commit. Load, hydrate, and compact again.`,
          { branch: this.branch, overlappingChunks: [], head: this.head, moved: true }
        );
      }
      throw err;
    }

    this.manifest = next;
    this.head = committed.commit;
    this._manifestCommit = committed.commit;
    this._manifestObjectId = files[files.length - 1].id;
    this._manifestDigest = manifestDigest;
    this.known = new Set(byId.keys());
    this._treeIds = new Set(byId.keys());

    return {
      commit: committed.commit,
      chunksRead: total,
      distinctObjects: byId.size,
      uploaded: files.filter((f) => !f.skipUpload).length,
      storedBytes: [...byId.values()].reduce((s, b) => s + b.length, 0),
      unreachableAfter: nowUnreachable.length,
      readSeconds,
      requests: this.host.requestCount - requestsBefore,
      seconds: (Date.now() - started) / 1000
    };
  }

  stats() {
    return manifestModule.stats(this.manifest);
  }

  /** Set an encrypted machine's manifest MAC over everything else in it. */
  async _authenticate(next) {
    if (!next.encryption || typeof this.cipher.macHex !== "function") return;
    if (next.encryption.salt && !next.encryption.mac) next.encryption = { ...next.encryption, mac: MANIFEST_MAC };
    next.mac = await this.cipher.macHex(manifestModule.authenticatedBytes(next));
  }
}

/**
 * Whether this cipher can read this manifest's chunks. The plaintext cipher
 * passes bytes through, so an encrypted machine restored without its
 * passphrase would put ciphertext on the disk, and one attached without it
 * would mix plaintext chunks into an encrypted machine. A cipher derived for
 * another salt would fail on every chunk; a cipher on a plaintext machine would
 * mix the other way.
 */
export function checkCipher(manifest, cipher) {
  const salt = manifest.encryption && manifest.encryption.salt;
  const have = cipher && cipher.saltHex;
  if (manifest.encryption && !have) {
    throw new Error(
      "this machine is encrypted and no passphrase was given. Without one its " +
      "chunks would reach the disk as ciphertext; nothing was written."
    );
  }
  if (!manifest.encryption && have) {
    throw new Error(
      "this machine is not encrypted, but a cipher was given. Its chunks would " +
      "fail to decrypt, and a sync would put ciphertext into a plaintext machine."
    );
  }
  if (salt && have && salt !== cipher.saltHex) {
    throw new Error(
      `the cipher was derived for salt ${cipher.saltHex}, and this machine's is ${salt}; ` +
      `derive it with the manifest's salt.`
    );
  }
}

/**
 * Check an encrypted machine's manifest MAC. Without it, anyone who can write
 * the repository could rewrite which object sits at which index, or strip the
 * digests, and the chunks would still decrypt. A plaintext machine has no key
 * to authenticate with; its manifest is authenticated only by a pinned digest.
 */
export async function checkManifestMac(manifest, cipher, acceptUnauthenticated = false) {
  if (!manifest.encryption) return;
  if (!manifest.mac) {
    if (acceptUnauthenticated) return;
    throw new Error(
      "this encrypted machine's manifest carries no MAC, so its chunk list could " +
      "have been changed by anyone who can write the repository. Pass " +
      "acceptUnauthenticatedManifest for a machine written before manifests were " +
      "authenticated; its next sync adds one."
    );
  }
  const ok = typeof cipher.verifyMac === "function"
    && await cipher.verifyMac(manifestModule.authenticatedBytes(manifest), manifest.mac);
  if (!ok) {
    throw new Error(
      "the manifest's MAC does not verify under this passphrase: it was changed by " +
      "someone without the key, or the passphrase is wrong. Nothing was written."
    );
  }
}

/**
 * Rebuild a disk from a commit alone.
 *
 * Restoration is base plus written chunks, never blank plus written chunks. The
 * distinction is invisible while the base image is empty and silently corrupts
 * the disk once it is not.
 *
 * @param {Object} options
 * @param {import("../host/adapter.js").Host} options.host
 * @param {string} options.branch
 * @param {Object} [options.cipher]
 * @param {(url: string) => Promise<Uint8Array>} [options.fetchBase] how to load the base image
 * @param {(id: string) => Promise<Uint8Array|null>} [options.cdn] optional fast path for objects
 */
export async function restore({
  host, branch, commit, tree, cipher = plaintextCipher, fetchBase, cdn,
  manifestDigest = null, concurrency = 8, onEvent = () => {},
  acceptUnauthenticatedManifest = false
}) {
  // A branch names the newest state; a commit names any of them. Bisect needs
  // the second, and it is the same work once the tree is known.
  let ref;
  if (commit) {
    ref = { commit, tree: tree || (await host.readCommit(commit)).tree };
  } else {
    ref = await host.resolveRef(branch);
    if (!ref) throw new Error(`branch ${branch} does not exist`);
  }

  const entries = await host.readTree(ref.tree);
  const manifestEntry = entries.find((e) => e.path === manifestModule.MANIFEST_PATH);
  if (!manifestEntry) throw new Error(`commit ${ref.commit} has no manifest`);
  const manifestObject = await host.readObject(manifestEntry.id);
  if (manifestDigest) {
    // The one check that does not run through a SHA-1 address. Everything below
    // it is verified against digests this manifest carries, so if the manifest
    // is the one the user pinned, the whole restore is SHA-256 rooted. It also
    // refuses a stale state: an older commit carries an older manifest.
    const actual = await sha256Hex(manifestObject);
    if (actual !== manifestDigest) {
      throw new Error(
        `the manifest at ${ref.commit} digests to ${actual}, not the pinned ` +
        `${manifestDigest}. This is either a different state than the one pinned ` +
        `or a substituted one; nothing has been written to the disk.`
      );
    }
  }
  const manifest = manifestModule.parse(manifestObject);
  checkCipher(manifest, cipher);
  await checkManifestMac(manifest, cipher, acceptUnauthenticatedManifest);
  // A pinned manifest promises a restore checked end to end, which a manifest
  // with a chunk lacking its digest cannot keep; nor can a current-format
  // manifest that lacks one, since the engine writes one for every chunk.
  const requireDigests = !!manifestDigest || manifestModule.requiresDigests(manifest);
  if (manifestDigest && !manifestModule.verifiable(manifest).complete) {
    throw new Error(
      "the pinned manifest names chunks with no SHA-256 digest, so this restore " +
      "could not be checked end to end; nothing was written."
    );
  }

  const disk = await loadBase(manifest, fetchBase, onEvent);

  // Chunks are independent, so up to `concurrency` of them are in flight at
  // once. The count of requests is the same at any width; only the wall clock
  // changes, which is what a machine waiting to boot cares about.
  let fromCdn = 0, fromApi = 0, reused = 0;
  const indices = manifestModule.indices(manifest);
  // Two positions can name one object, when the guest copied a file onto
  // chunk-aligned blocks. The object is fetched once and written to each.
  const inFlight = new Map();
  const fetchObject = (id) => {
    if (!inFlight.has(id)) {
      inFlight.set(id, (async () => {
        let stored = null;
        if (cdn) {
          // Read-your-writes: the CDN can lag a commit it has not seen, so a
          // miss falls back to the object API rather than failing the boot.
          try { stored = await cdn(id); } catch { stored = null; }
          if (stored) fromCdn++;
        }
        if (!stored) { stored = await host.readObject(id); fromApi++; }
        return stored;
      })());
    } else {
      reused++;
    }
    return inFlight.get(id);
  };
  let next = 0;
  const worker = async () => {
    for (;;) {
      const at = next++;
      if (at >= indices.length) return;
      const index = indices[at];
      const id = manifest.chunks[String(index)];
      const stored = await fetchObject(id);
      await verifyChunk(stored, manifest, index, id, requireDigests);
      const plaintext = await cipher.decrypt(stored, positionAad(manifest.encryption, index));
      const { offset } = chunkExtent(index, manifest.chunkSize, manifest.diskSize);
      disk.set(plaintext, offset);
    }
  };
  const width = Math.max(1, Math.min(Math.floor(concurrency) || 1, indices.length || 1));
  await Promise.all(Array.from({ length: width }, worker));

  return {
    manifest,
    disk,
    commit: ref.commit,
    chunksApplied: indices.length,
    fromCdn,
    fromApi,
    reused
  };
}

/**
 * Check a chunk against the digest the manifest recorded for it.
 *
 * A chunk with no digest is refused wherever the format promises one, which
 * is every manifest from version 4 and any pinned one: there, a missing digest
 * is a manifest someone stripped. A manifest written before digests existed
 * still restores unpinned, unverified; verifiable() says so.
 */
async function verifyChunk(stored, manifest, index, id, required = false) {
  const expected = (manifest.digests || {})[String(index)];
  if (!expected) {
    if (!required) return;
    throw new Error(
      `chunk ${index} has no digest in a manifest that promises one for every chunk; ` +
      `the manifest was altered. The disk was not modified.`
    );
  }
  const actual = await sha256Hex(stored);
  if (actual !== expected) {
    throw new Error(
      `chunk ${index} does not match the digest recorded for it. The object at ` +
      `${id} is ${actual.slice(0, 12)} where the manifest expects ` +
      `${expected.slice(0, 12)}. Object ids are git SHA-1, so a collision or a ` +
      `rewritten object reaches this point; the disk was not modified.`
    );
  }
}

function fmtMb(bytes) {
  const mb = bytes / 1048576;
  return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
}

function fmtKb(bytes) {
  return `${Math.round(bytes / 1024)} KB`;
}

async function loadBase(manifest, fetchBase, onEvent) {
  if (manifest.baseIsBlank) {
    onEvent({ type: "base-blank" });
    return new Uint8Array(manifest.diskSize);
  }
  if (!fetchBase) {
    throw new Error(
      `manifest declares a non-blank base (${manifest.base}) but no fetchBase was ` +
      `provided. Restoring onto zeros would corrupt the disk.`
    );
  }
  onEvent({ type: "base-loading", url: manifest.base });
  const bytes = await fetchBase(manifest.base);
  const disk = new Uint8Array(manifest.diskSize);
  disk.set(bytes.subarray(0, Math.min(bytes.length, manifest.diskSize)));
  onEvent({ type: "base-loaded", bytes: bytes.length });
  return disk;
}
