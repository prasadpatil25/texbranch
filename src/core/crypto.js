// Optional client-side encryption of chunks.
//
// Storage systems normally resist encryption because it destroys
// deduplication. Here deduplication is free space, a format's repeated
// structure and whatever the user copies: 1.08x on a 94%-full disk. Free space
// survives encryption as absence. The rest is lost, which measured as 5 more
// restore requests on the 256 MB working machine and a quarter more on the 1 GB
// corpus machine, whose repeats are copies made with tar (traces/encrypted.json).
//
// It also answers the sharpest privacy problem the design has. A
// version-controlled disk cannot forget, so a secret written once and deleted in
// the guest survives in that commit's chunk until compaction and the host's
// garbage collector agree to remove it. Encrypting before upload means the host
// never held the plaintext in the first place.
//
// Nonces are random. An earlier version derived them from the plaintext
// under the key, so that identical chunks encrypted identically and free
// space still collapsed to one object. That is a deterministic scheme, and a
// deterministic scheme leaks equality: anyone who can read the repository and
// get content onto the disk learns whether that content was already there,
// with no key at all (Harnik et al., 2010). The measurement that motivated
// determinism also removes most of the need for it. The bulk of deduplication
// is free space, so the engine now represents a zeroed chunk on a blank base by
// absence, exactly as an unwritten chunk, and nothing about occupied chunks
// need be equal to anything. Every occupied chunk therefore
// gets a fresh 96-bit nonce and the ordinary AES-GCM guarantee.
//
// Each ciphertext is also bound to its position. The manifest says which
// object sits at which chunk index, and the manifest is a plain git object a
// host could rewrite: without a pinned manifest digest, a host that moved the
// machine's own ciphertexts between positions would produce a disk that
// decrypts cleanly and is wrong. With the chunk index and the salt as
// additional authenticated data, a ciphertext decrypts only at the index it
// was made for. What this does not bind is time: an older ciphertext for the
// same index still decrypts there.
//
// The manifest itself is authenticated. The passphrase derivation yields a
// second key, and every manifest an encrypted machine commits carries an
// HMAC-SHA256 under it over everything but the MAC itself. A host without the
// passphrase can then change nothing in the manifest: not which object sits at
// which index, not a digest, not the version. What it can still do is serve a
// whole older manifest, authentic in its day, which is the rollback the pinned
// manifest digest exists to refuse.

const subtle = globalThis.crypto.subtle;
const encoder = new TextEncoder();

const PBKDF2_ITERATIONS = 250000;
const NONCE_BYTES = 12;
const SALT_BYTES = 16;
/** How the manifest names the position binding, so an older manifest without it still reads. */
export const AAD_INDEX = "index-salt";
/** How the manifest names its authentication. */
export const MANIFEST_MAC = "hmac-sha256";

/** Encryption parameters recorded in the manifest. Never includes the key. */
export function describe(params) {
  return params
    ? {
        algorithm: "AES-GCM-256",
        kdf: `PBKDF2-SHA256-${PBKDF2_ITERATIONS}`,
        nonce: "random-96",
        aad: AAD_INDEX,
        mac: MANIFEST_MAC,
        salt: params.saltHex
      }
    : null;
}

/**
 * The additional authenticated data for a chunk, or undefined for a manifest
 * written before positions were bound. Callers pass the manifest's encryption
 * record so an old machine keeps decrypting.
 */
export function positionAad(encryption, index) {
  if (!encryption || encryption.aad !== AAD_INDEX) return undefined;
  return encoder.encode(`${encryption.salt}:${index}`);
}

export function randomSaltHex() {
  const salt = new Uint8Array(SALT_BYTES);
  globalThis.crypto.getRandomValues(salt);
  return [...salt].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/**
 * Derive a chunk cipher from a passphrase. The salt must be stored in the
 * manifest and reused, or previously written chunks become unreadable.
 *
 * @param {string} passphrase
 * @param {string} saltHex from randomSaltHex(), or an existing manifest
 * @returns {Promise<ChunkCipher>}
 */
export async function deriveCipher(passphrase, saltHex) {
  if (!passphrase) throw new Error("a passphrase is required");
  if (!saltHex) throw new Error("a salt is required; reuse the manifest's salt");

  const material = await subtle.importKey(
    "raw", encoder.encode(passphrase), "PBKDF2", false, ["deriveBits"]
  );
  // Two blocks of output. PBKDF2's first block does not depend on how many
  // follow, so the chunk key is the 256 bits it always was and every chunk
  // already written still decrypts; the second block keys the manifest's MAC.
  const bits = new Uint8Array(await subtle.deriveBits(
    { name: "PBKDF2", salt: hexToBytes(saltHex), iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    material,
    512
  ));
  const aesKey = await subtle.importKey(
    "raw", bits.slice(0, 32), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]
  );
  const macKey = await subtle.importKey(
    "raw", bits.slice(32, 64), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]
  );
  return new ChunkCipher(aesKey, saltHex, macKey);
}

export class ChunkCipher {
  constructor(aesKey, saltHex, macKey = null) {
    this._aes = aesKey;
    this._mac = macKey;
    this.saltHex = saltHex;
  }

  /**
   * The manifest's MAC, hex: HMAC-SHA256 over the bytes manifest.js's
   * authenticatedBytes() gives, which is the manifest without the MAC.
   * @param {Uint8Array} bytes
   * @returns {Promise<string>}
   */
  async macHex(bytes) {
    if (!this._mac) throw new Error("this cipher has no manifest key");
    const tag = new Uint8Array(await subtle.sign("HMAC", this._mac, bytes));
    return [...tag].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  /** Whether a manifest's MAC verifies, compared in constant time by the platform. */
  async verifyMac(bytes, hex) {
    if (!this._mac || !/^[0-9a-f]{64}$/.test(String(hex))) return false;
    return subtle.verify("HMAC", this._mac, hexToBytes(hex), bytes);
  }

  /**
   * Encrypt one chunk under a fresh random nonce, prepended so the stored
   * object is self-describing. The same plaintext encrypts differently every
   * time, which is the point. With 96-bit nonces the birthday bound is around
   * 2^32 chunks per key, some 10^15 bytes at this chunk size.
   * @param {Uint8Array} plaintext
   * @param {Uint8Array} [aad] what the ciphertext is bound to; see positionAad
   * @returns {Promise<Uint8Array>}
   */
  async encrypt(plaintext, aad) {
    const nonce = new Uint8Array(NONCE_BYTES);
    globalThis.crypto.getRandomValues(nonce);
    const params = aad ? { name: "AES-GCM", iv: nonce, additionalData: aad } : { name: "AES-GCM", iv: nonce };
    const sealed = new Uint8Array(await subtle.encrypt(params, this._aes, plaintext));
    const out = new Uint8Array(NONCE_BYTES + sealed.length);
    out.set(nonce, 0);
    out.set(sealed, NONCE_BYTES);
    return out;
  }

  /**
   * @param {Uint8Array} stored nonce-prefixed ciphertext
   * @param {Uint8Array} [aad] the same binding the chunk was encrypted under
   * @returns {Promise<Uint8Array>}
   */
  async decrypt(stored, aad) {
    if (stored.length <= NONCE_BYTES) throw new Error("ciphertext too short");
    const nonce = stored.slice(0, NONCE_BYTES);
    const body = stored.slice(NONCE_BYTES);
    const params = aad ? { name: "AES-GCM", iv: nonce, additionalData: aad } : { name: "AES-GCM", iv: nonce };
    try {
      return new Uint8Array(await subtle.decrypt(params, this._aes, body));
    } catch {
      throw new Error(
        "chunk failed to decrypt: wrong passphrase, an object moved to a position it was " +
        "not encrypted for, or a corrupt object"
      );
    }
  }
}

/** A pass-through used when encryption is disabled, so callers need no branches. */
export const plaintextCipher = {
  saltHex: null,
  async encrypt(bytes) { return bytes; },
  async decrypt(bytes) { return bytes; }
};
