// xz decompression in plain JavaScript, for TeX Live's package containers.
//
// The tab's engine (BusyTeX) takes a file its packs lack from TeX Live's own
// container for the package, `<package>.tar.xz` from the mirror
// (spikes/tex/tlnet/archive/). It used to hand the container to the machine,
// whose chroot has xz (src/tex/files.js containerFiles()), which is one of
// the reasons the tab's engine needed the machine booted. A browser has
// gzip, deflate and brotli (DecompressionStream) but no xz, and the project
// adds no dependency (AGENTS.md), so the decoder is here: the .xz container
// format with its CRC32/CRC64 checks, LZMA2 chunks, and the LZMA decoder
// under them, written from the format specifications
// (https://tukaani.org/xz/xz-file-format.txt, the LZMA SDK's description).
//
// Scope: what `xz` writes for a .tar.xz -- one or more streams, blocks whose
// only filter is LZMA2, any of the four check types (SHA-256 is skipped, not
// verified). A block with another filter (BCJ, delta) is refused by name.
// The whole output is kept in one growing buffer, so the dictionary is the
// output itself: a match reads back from it, which is what LZMA's sliding
// window means when nothing is ever dropped. Measured against `xz -d` on
// every container of the mirror, byte for byte (src/test-tex-xz.mjs runs a
// sample of them; tools/xz-corpus.mjs all 1,548).

export class XzError extends Error {}

const MAGIC = [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00];
const FOOTER_MAGIC = [0x59, 0x5a];
const LZMA2_FILTER = 0x21;
const CHECK_SIZE = [0, 4, 4, 4, 8, 8, 8, 16, 16, 16, 32, 32, 32, 64, 64, 64];

// --- checks ---------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes, from = 0, to = bytes.length) {
  let c = 0xffffffff;
  for (let i = from; i < to; i++) c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// CRC64 (ECMA-182, reflected), as two 32-bit halves: BigInt is far too slow
// for tens of megabytes.
const CRC64_LO = new Uint32Array(256);
const CRC64_HI = new Uint32Array(256);
(() => {
  const POLY_LO = 0xd7870f42, POLY_HI = 0xc96c5795;
  for (let n = 0; n < 256; n++) {
    let lo = n, hi = 0;
    for (let k = 0; k < 8; k++) {
      const carry = lo & 1;
      lo = ((lo >>> 1) | ((hi & 1) << 31)) >>> 0;
      hi = hi >>> 1;
      if (carry) { lo = (lo ^ POLY_LO) >>> 0; hi = (hi ^ POLY_HI) >>> 0; }
    }
    CRC64_LO[n] = lo;
    CRC64_HI[n] = hi;
  }
})();

/** CRC64 as [low, high] 32-bit words. */
export function crc64(bytes, from = 0, to = bytes.length) {
  let lo = 0xffffffff, hi = 0xffffffff;
  for (let i = from; i < to; i++) {
    const idx = (lo ^ bytes[i]) & 0xff;
    lo = (((lo >>> 8) | (hi << 24)) ^ CRC64_LO[idx]) >>> 0;
    hi = ((hi >>> 8) ^ CRC64_HI[idx]) >>> 0;
  }
  return [(lo ^ 0xffffffff) >>> 0, (hi ^ 0xffffffff) >>> 0];
}

const u32le = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;

// --- output -------------------------------------------------------------------------

class Output {
  constructor(size = 1 << 20) {
    this.buf = new Uint8Array(size);
    this.len = 0;
  }
  ensure(extra) {
    if (this.len + extra <= this.buf.length) return;
    let size = this.buf.length;
    while (size < this.len + extra) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }
  bytes() { return this.buf.slice(0, this.len); }
}

// --- LZMA2 and LZMA ----------------------------------------------------------------

// Offsets into one probability array.
const IS_MATCH = 0;              // [state 12][posState 16]
const IS_REP = 192;              // [state]
const IS_REP_G0 = 204;
const IS_REP_G1 = 216;
const IS_REP_G2 = 228;
const IS_REP0_LONG = 240;        // [state][posState]
const POS_SLOT = 432;            // [lenState 4][64]
const SPEC_POS = 688;            // 128 - 14
const ALIGN = 802;               // 16
const LEN_CODER = 818;           // choice, choice2, low [16][8], mid [16][8], high [256]
const REP_LEN_CODER = 1332;
const LITERAL = 1846;            // 0x300 << (lc + lp)
const END_POS_MODEL_INDEX = 14;

/**
 * One LZMA2 stream (a block's data) from `src` at `start`, appended to
 * `out`. Returns where the stream ended in `src`.
 */
function decodeLzma2(src, start, out) {
  let ip = start;
  let lc = 0, lp = 0, pb = 0, propsKnown = false;
  let probs = null;
  let state = 0, rep0 = 0, rep1 = 0, rep2 = 0, rep3 = 0;
  let dictStart = out.len;
  let pending = 0;               // match bytes still owed when a chunk ended inside one
  let first = true;
  const need = (n) => { if (ip + n > src.length) throw new XzError("the LZMA2 data ends early"); };

  const resetState = () => {
    const size = LITERAL + (0x300 << (lc + lp));
    if (!probs || probs.length !== size) probs = new Uint16Array(size);
    probs.fill(1024);
    state = 0; rep0 = rep1 = rep2 = rep3 = 0; pending = 0;
  };

  for (;;) {
    need(1);
    const control = src[ip++];
    if (control === 0x00) {
      if (pending) throw new XzError("the LZMA2 data ends inside a match");
      return ip;
    }
    if (control === 0x01 || control === 0x02) {
      // An uncompressed chunk; 0x01 resets the dictionary.
      if (control === 0x01) dictStart = out.len;
      else if (first) throw new XzError("the first LZMA2 chunk does not reset the dictionary");
      if (pending) throw new XzError("an uncompressed LZMA2 chunk inside a match");
      first = false;
      need(2);
      const size = ((src[ip] << 8) | src[ip + 1]) + 1;
      ip += 2;
      need(size);
      out.ensure(size);
      out.buf.set(src.subarray(ip, ip + size), out.len);
      out.len += size;
      ip += size;
      continue;
    }
    if (control < 0x80) throw new XzError(`an LZMA2 control byte that is not one (0x${control.toString(16)})`);
    need(4);
    const usize = ((control & 0x1f) << 16) + (src[ip] << 8) + src[ip + 1] + 1;
    const csize = (src[ip + 2] << 8) + src[ip + 3] + 1;
    ip += 4;
    const mode = (control >>> 5) & 3;
    if (mode === 3) dictStart = out.len;
    else if (first) throw new XzError("the first LZMA2 chunk does not reset the dictionary");
    if (mode >= 2) {
      need(1);
      let props = src[ip++];
      if (props > 224) throw new XzError("LZMA properties out of range");
      lc = props % 9; props = (props / 9) | 0;
      lp = props % 5; pb = (props / 5) | 0;
      if (lc + lp > 4) throw new XzError("LZMA2 allows lc + lp of at most 4");
      propsKnown = true;
    } else if (!propsKnown) {
      throw new XzError("an LZMA2 chunk before its properties");
    }
    if (mode >= 1) resetState();
    first = false;
    need(csize);
    decodeChunk(ip, ip + csize, usize);
    ip += csize;
  }

  function decodeChunk(begin, end, usize) {
    out.ensure(usize);
    const buf = out.buf;
    let o = out.len;
    const limit = o + usize;
    const pbMask = (1 << pb) - 1, lpMask = (1 << lp) - 1;

    // The range decoder over this chunk's bytes.
    let rp = begin;
    if (src[rp++] !== 0) throw new XzError("an LZMA chunk that does not start with 0");
    let code = ((src[rp] << 24) | (src[rp + 1] << 16) | (src[rp + 2] << 8) | src[rp + 3]) >>> 0;
    rp += 4;
    let range = 0xffffffff;

    const bit = (i) => {
      if (range < 0x1000000) { range = (range << 8) >>> 0; code = ((code << 8) | src[rp++]) >>> 0; }
      const p = probs[i];
      const bound = (range >>> 11) * p;
      if (code < bound) { range = bound; probs[i] = p + ((2048 - p) >>> 5); return 0; }
      range -= bound; code -= bound; probs[i] = p - (p >>> 5); return 1;
    };
    const tree = (base, bits) => {
      let m = 1;
      for (let i = 0; i < bits; i++) m = (m << 1) | bit(base + m);
      return m - (1 << bits);
    };
    const reverse = (base, bits) => {
      let m = 1, sym = 0;
      for (let i = 0; i < bits; i++) { const b = bit(base + m); m = (m << 1) | b; sym |= b << i; }
      return sym;
    };
    const direct = (bits) => {
      let r = 0;
      for (let i = 0; i < bits; i++) {
        if (range < 0x1000000) { range = (range << 8) >>> 0; code = ((code << 8) | src[rp++]) >>> 0; }
        range >>>= 1;
        let b = 0;
        if (code >= range) { code -= range; b = 1; }
        r = r * 2 + b;
      }
      return r;
    };
    const length = (base, posState) => {
      if (bit(base) === 0) return tree(base + 2 + posState * 8, 3);
      if (bit(base + 1) === 0) return 8 + tree(base + 130 + posState * 8, 3);
      return 16 + tree(base + 258, 8);
    };
    const copy = (dist, len) => {
      if (dist >= o - dictStart) throw new XzError("an LZMA match reaches before the dictionary");
      const n = Math.min(len, limit - o);
      for (let i = 0; i < n; i++, o++) buf[o] = buf[o - dist - 1];
      pending = len - n;
    };

    if (pending) copy(rep0, pending);
    while (o < limit) {
      const pos = o - dictStart;
      const posState = pos & pbMask;
      if (bit(IS_MATCH + (state << 4) + posState) === 0) {
        const prev = pos > 0 ? buf[o - 1] : 0;
        const base = LITERAL + 0x300 * (((pos & lpMask) << lc) + (prev >>> (8 - lc)));
        let sym = 1;
        if (state >= 7) {
          let match = buf[o - rep0 - 1];
          do {
            const matchBit = (match >>> 7) & 1;
            match = (match << 1) & 0xff;
            const b = bit(base + ((1 + matchBit) << 8) + sym);
            sym = (sym << 1) | b;
            if (matchBit !== b) break;
          } while (sym < 0x100);
        }
        while (sym < 0x100) sym = (sym << 1) | bit(base + sym);
        buf[o++] = sym & 0xff;
        state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6;
        continue;
      }
      let len;
      if (bit(IS_REP + state) === 0) {
        rep3 = rep2; rep2 = rep1; rep1 = rep0;
        len = length(LEN_CODER, posState);
        state = state < 7 ? 7 : 10;
        const slot = tree(POS_SLOT + ((len < 3 ? len : 3) << 6), 6);
        if (slot < 4) {
          rep0 = slot;
        } else {
          const bits = (slot >>> 1) - 1;
          let dist = (2 | (slot & 1)) * 2 ** bits;
          if (slot < END_POS_MODEL_INDEX) dist += reverse(SPEC_POS + dist - slot - 1, bits);
          else dist += direct(bits - 4) * 16 + reverse(ALIGN, 4);
          if (dist === 0xffffffff) throw new XzError("an end marker inside an LZMA2 chunk");
          rep0 = dist;
        }
      } else {
        if (bit(IS_REP_G0 + state) === 0) {
          if (bit(IS_REP0_LONG + (state << 4) + posState) === 0) {
            state = state < 7 ? 9 : 11;
            copy(rep0, 1);
            continue;
          }
        } else {
          let dist;
          if (bit(IS_REP_G1 + state) === 0) {
            dist = rep1;
          } else {
            if (bit(IS_REP_G2 + state) === 0) dist = rep2;
            else { dist = rep3; rep3 = rep2; }
            rep2 = rep1;
          }
          rep1 = rep0;
          rep0 = dist;
        }
        len = length(REP_LEN_CODER, posState);
        state = state < 7 ? 8 : 11;
      }
      copy(rep0, len + 2);
    }
    // A chunk ends where its compressed size says, with the coder's code at
    // zero (xz's own check): the encoder's flush bytes are part of it, and a
    // damaged one would otherwise decode as if nothing were wrong.
    if (range < 0x1000000) { range = (range << 8) >>> 0; code = ((code << 8) | src[rp++]) >>> 0; }
    if (rp !== end || code !== 0) throw new XzError("an LZMA chunk does not end where its size says: the data is damaged");
    out.len = o;
  }
}

// --- the .xz container ---------------------------------------------------------------

function varint(src, at) {
  let value = 0, scale = 1, i = 0;
  for (;;) {
    if (at.pos >= src.length || i >= 9) throw new XzError("a size field that does not end");
    const b = src[at.pos++];
    value += (b & 0x7f) * scale;
    scale *= 128;
    i++;
    if (!(b & 0x80)) return value;
  }
}

function checkBlock(src, at, checkType, out, from) {
  const size = CHECK_SIZE[checkType];
  if (at + size > src.length) throw new XzError("a block's check is cut off");
  if (checkType === 1) {
    if (crc32(out.buf, from, out.len) !== u32le(src, at)) throw new XzError("a block's CRC32 does not match: the data is damaged");
  } else if (checkType === 4) {
    const [lo, hi] = crc64(out.buf, from, out.len);
    if (lo !== u32le(src, at) || hi !== u32le(src, at + 4)) throw new XzError("a block's CRC64 does not match: the data is damaged");
  }
  return at + size;
}

/** An .xz file's whole contents. */
export function unxz(src) {
  const input = src instanceof Uint8Array ? src : new Uint8Array(src);
  const out = new Output(Math.max(1 << 16, input.length * 4));
  let pos = 0;
  let streams = 0;
  while (pos < input.length) {
    // Stream padding between streams: zeros, in fours.
    if (streams > 0 && input[pos] === 0) {
      if (pos + 4 > input.length || u32le(input, pos) !== 0) throw new XzError("stream padding that is not zeros");
      pos += 4;
      continue;
    }
    if (pos + 12 > input.length || MAGIC.some((b, i) => input[pos + i] !== b)) {
      throw new XzError(streams ? "data after the last xz stream" : "not an xz file");
    }
    if (input[pos + 6] !== 0 || (input[pos + 7] & 0xf0)) throw new XzError("xz stream flags this decoder does not know");
    if (crc32(input, pos + 6, pos + 8) !== u32le(input, pos + 8)) throw new XzError("the stream header's CRC32 does not match");
    const checkType = input[pos + 7] & 0x0f;
    pos += 12;

    // Blocks, until the index.
    for (;;) {
      if (pos >= input.length) throw new XzError("the xz stream ends before its index");
      if (input[pos] === 0) break;
      const blockStart = pos;
      const headerSize = (input[pos] + 1) * 4;
      if (pos + headerSize > input.length) throw new XzError("a block header is cut off");
      if (crc32(input, pos, pos + headerSize - 4) !== u32le(input, pos + headerSize - 4)) {
        throw new XzError("a block header's CRC32 does not match");
      }
      const flags = input[pos + 1];
      if (flags & 0x3c) throw new XzError("block flags this decoder does not know");
      const filters = (flags & 3) + 1;
      const at = { pos: pos + 2 };
      if (flags & 0x40) varint(input, at);
      if (flags & 0x80) varint(input, at);
      for (let f = 0; f < filters; f++) {
        const id = varint(input, at);
        const propSize = varint(input, at);
        at.pos += propSize;
        if (id !== LZMA2_FILTER) {
          throw new XzError(`an xz filter this decoder does not run (0x${id.toString(16)}; it runs LZMA2 alone)`);
        }
      }
      if (filters !== 1) throw new XzError("an xz block with more than one filter");
      pos += headerSize;
      const from = out.len;
      pos = decodeLzma2(input, pos, out);
      while ((pos - blockStart) % 4) {
        if (input[pos++] !== 0) throw new XzError("block padding that is not zeros");
      }
      pos = checkBlock(input, pos, checkType, out, from);
    }

    // The index: its records, padding, CRC32. Then the footer.
    const indexStart = pos;
    const at = { pos: pos + 1 };
    const records = varint(input, at);
    for (let r = 0; r < records; r++) { varint(input, at); varint(input, at); }
    pos = at.pos;
    while ((pos - indexStart) % 4) {
      if (input[pos++] !== 0) throw new XzError("index padding that is not zeros");
    }
    if (crc32(input, indexStart, pos) !== u32le(input, pos)) throw new XzError("the index's CRC32 does not match");
    pos += 4;
    if (pos + 12 > input.length || input[pos + 10] !== FOOTER_MAGIC[0] || input[pos + 11] !== FOOTER_MAGIC[1]) {
      throw new XzError("the xz stream footer is missing");
    }
    pos += 12;
    streams++;
  }
  if (!streams) throw new XzError("not an xz file");
  return out.bytes();
}
