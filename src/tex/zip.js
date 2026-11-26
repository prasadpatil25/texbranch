// A project as a .zip, for taking it elsewhere.
//
// The branch is the project's home, but a writer moving a paper to Overleaf
// or a journal's submission system, or keeping an offline copy, wants one
// file: Overleaf imports a .zip and exports one. The page already has the
// files' bytes (one guest command reads them all, files.js readMany()), so
// this writes the archive (and reads one, below, for the way in): local headers, the data, a central
// directory, the end record. Names are UTF-8 and flagged as such (bit 11), so
// résumé.tex stays itself. Each file is deflated when the platform can
// (CompressionStream's "deflate-raw", in every current browser and in Node)
// and stored when that does not make it smaller -- a PNG or a PDF figure is
// compressed already. No ZIP64: a project of 65,535 files or 4 GiB is
// refused rather than written wrong. No dependency: the format is a page of
// arithmetic.

/** CRC-32 (IEEE), the checksum every zip entry carries. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** A date as the two 16-bit words zip keeps: local time, two-second steps, 1980 on. */
function dosTime(date) {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    day: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  };
}

/** Raw deflate through the platform's CompressionStream, or null where there is none. */
async function deflateRaw(bytes) {
  if (typeof CompressionStream !== "function") return null;
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }
}

/**
 * Write a zip archive.
 *
 * @param {Array<{path: string, bytes: Uint8Array}>} files paths relative to the archive's root
 * @param {Object} [options]
 * @param {Date} [options.date] every entry's time (now)
 * @param {boolean} [options.compress] deflate where it helps (true)
 * @returns {Promise<Uint8Array>}
 */
export async function zip(files, { date = new Date(), compress = true } = {}) {
  if (files.length > 0xffff) throw new Error(`a zip holds at most 65535 files without ZIP64; this project has ${files.length}`);
  const { time, day } = dosTime(date);
  const encoder = new TextEncoder();
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { path, bytes } of files) {
    const name = encoder.encode(String(path).replace(/^\/+/, ""));
    if (!name.length || name.length > 0xffff) throw new Error(`${JSON.stringify(path)} cannot be a zip entry's name`);
    const crc = crc32(bytes);
    const deflated = compress ? await deflateRaw(bytes) : null;
    const packed = deflated && deflated.length < bytes.length ? deflated : bytes;
    const method = packed === bytes ? 0 : 8;
    if (offset + 30 + name.length + packed.length > 0xffffffff) throw new Error("a zip over 4 GiB needs ZIP64, which this does not write");

    const local = new Uint8Array(30 + name.length);
    const l = new DataView(local.buffer);
    l.setUint32(0, 0x04034b50, true);
    l.setUint16(4, 20, true);              // version needed: 2.0
    l.setUint16(6, 0x0800, true);          // the name is UTF-8
    l.setUint16(8, method, true);
    l.setUint16(10, time, true);
    l.setUint16(12, day, true);
    l.setUint32(14, crc, true);
    l.setUint32(18, packed.length, true);
    l.setUint32(22, bytes.length, true);
    l.setUint16(26, name.length, true);
    l.setUint16(28, 0, true);
    local.set(name, 30);

    const central = new Uint8Array(46 + name.length);
    const c = new DataView(central.buffer);
    c.setUint32(0, 0x02014b50, true);
    c.setUint16(4, 20, true);              // made by: 2.0
    c.setUint16(6, 20, true);
    c.setUint16(8, 0x0800, true);
    c.setUint16(10, method, true);
    c.setUint16(12, time, true);
    c.setUint16(14, day, true);
    c.setUint32(16, crc, true);
    c.setUint32(20, packed.length, true);
    c.setUint32(24, bytes.length, true);
    c.setUint16(28, name.length, true);
    c.setUint32(42, offset, true);         // where the local header is
    central.set(name, 46);

    locals.push(local, packed);
    centrals.push(central);
    offset += local.length + packed.length;
  }
  const directory = centrals.reduce((n, entry) => n + entry.length, 0);
  const end = new Uint8Array(22);
  const e = new DataView(end.buffer);
  e.setUint32(0, 0x06054b50, true);
  e.setUint16(8, files.length, true);
  e.setUint16(10, files.length, true);
  e.setUint32(12, directory, true);
  e.setUint32(16, offset, true);

  const out = new Uint8Array(offset + directory + end.length);
  let at = 0;
  for (const part of [...locals, ...centrals, end]) { out.set(part, at); at += part.length; }
  return out;
}

// ---------------------------------------------------------------- reading
//
// The other way: a .zip uploaded or dropped on the file tree is unpacked into
// the project, which is how a project leaves Overleaf (Menu > Download >
// Source) or arrives from a journal's template page. The central directory
// is read, not the local headers, since a writer that streamed its output
// put the sizes after the data (a data descriptor) and left the local
// header's at zero. Stored and deflated entries only -- what every tool
// writes; deflate through DecompressionStream("deflate-raw"). An encrypted
// entry, ZIP64 and other methods are refused by name rather than unpacked
// wrong. A name not flagged UTF-8 is read as UTF-8 when it is valid UTF-8
// (what most tools write regardless) and as Latin-1 otherwise.

/** Raw inflate through the platform's DecompressionStream. */
async function inflateRaw(bytes) {
  if (typeof DecompressionStream !== "function") {
    throw new Error("this browser cannot inflate a zip entry (no DecompressionStream)");
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function entryName(raw, utf8) {
  if (utf8) return new TextDecoder().decode(raw);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    return String.fromCharCode(...raw);
  }
}

/**
 * Read a zip archive.
 *
 * @param {Uint8Array} bytes
 * @returns {Promise<Array<{path: string, bytes: Uint8Array}>>} files, in the
 *   archive's order; directories are left out
 */
export async function unzip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The end record is the last 22 bytes, or earlier by a comment of up to 64 KiB.
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) throw new Error("this is not a zip archive: it has no end-of-directory record");
  const count = view.getUint16(end + 10, true);
  const size = view.getUint32(end + 12, true);
  let at = view.getUint32(end + 16, true);
  if (count === 0xffff || size === 0xffffffff || at === 0xffffffff) {
    throw new Error("this zip is ZIP64 (over 65,535 files or 4 GiB), which this reader does not read");
  }
  if (at + size > end) throw new Error("this zip's directory runs past its end; the file is damaged or cut short");
  const files = [];
  for (let n = 0; n < count; n++) {
    if (at + 46 > bytes.length || view.getUint32(at, true) !== 0x02014b50) {
      throw new Error(`this zip's directory is damaged at entry ${n + 1} of ${count}`);
    }
    const flags = view.getUint16(at + 8, true);
    const method = view.getUint16(at + 10, true);
    const crc = view.getUint32(at + 16, true);
    const packed = view.getUint32(at + 20, true);
    const unpacked = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const local = view.getUint32(at + 42, true);
    const path = entryName(bytes.subarray(at + 46, at + 46 + nameLength), (flags & 0x0800) !== 0);
    at += 46 + nameLength + extraLength + commentLength;
    if (path.endsWith("/")) continue;
    if (flags & 0x0001) throw new Error(`${path} is encrypted in this zip; unpack it with its password first`);
    if (packed === 0xffffffff || unpacked === 0xffffffff || local === 0xffffffff) {
      throw new Error(`${path} needs ZIP64, which this reader does not read`);
    }
    if (local + 30 > bytes.length || view.getUint32(local, true) !== 0x04034b50) {
      throw new Error(`${path}: its local header is not where the directory says`);
    }
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const data = bytes.subarray(start, start + packed);
    if (data.length !== packed) throw new Error(`${path} is cut short in this zip`);
    let out;
    if (method === 0) out = data.slice();
    else if (method === 8) out = await inflateRaw(data);
    else throw new Error(`${path} is compressed with method ${method}; only stored and deflated entries are read`);
    if (out.length !== unpacked || crc32(out) !== crc) throw new Error(`${path} does not match its checksum; the zip is damaged`);
    files.push({ path, bytes: out });
  }
  return files;
}

/**
 * What of an unpacked archive belongs in a project: no macOS resource forks
 * (`__MACOSX/`, `._name`) or Finder files (`.DS_Store`), and no single folder
 * every entry sits in -- a template downloaded from GitHub or a journal is
 * often `name-main/` around the project, where Overleaf's export has the
 * files at the root. The folder is kept when it is all there is to tell the
 * project's files apart from another's (a root file beside it).
 */
export function projectEntries(files) {
  const kept = files.filter(({ path }) => {
    const parts = path.split("/");
    const base = parts[parts.length - 1];
    return !parts.includes("__MACOSX") && base !== ".DS_Store" && !base.startsWith("._") && base !== "";
  });
  const tops = new Set(kept.map(({ path }) => (path.includes("/") ? path.slice(0, path.indexOf("/")) : null)));
  if (kept.length && tops.size === 1 && !tops.has(null)) {
    const top = [...tops][0];
    return kept.map(({ path, bytes }) => ({ path: path.slice(top.length + 1), bytes }));
  }
  return kept;
}
