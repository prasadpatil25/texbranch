// Pure archive helpers shared by the two WASM lanes.
//
// Tectonic's bundle and BusyTeX's extra pack travel as gzipped GNU tar. These
// functions only decode the platform's own bytes: the browser and Node 22 both
// have DecompressionStream("gzip"), and the engine namespaces are flat, so a
// path is reduced to its name and stored with its bytes. The tar reader carries
// a long name (type "L") to the next regular entry, which is what GNU tar
// writes for paths over the 100-byte header field.

import { unxz } from "./xz.js";

/**
 * Gunzip in the platform, not in a WASM decode of our own.
 */
export async function gunzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Files into a tar archive the guest's busybox tar extracts.
 *
 * The writing side of untar(), for putting many project files on the disk in
 * one guest command (src/tex/files.js apply()): one archive through the 9p
 * share and one `tar -x` beat a cp per file by over ten times, because each
 * file read through 9p cost ~45 ms where tar's single sequential read costs
 * nothing much. Regular files only -- tar makes their directories -- owned
 * by root, mode 0644, the way a cp by the guest's root would leave a new
 * file. A path over the 100-byte name field gets a GNU long-name entry (type
 * "L") before it, which is what GNU tar writes and what both busybox and
 * untar() read. Names are UTF-8.
 *
 * @param {Array<{path: string, bytes: Uint8Array}>} files
 * @param {{mtime?: number}} [options] seconds since the epoch, for the headers
 * @returns {Uint8Array}
 */
export function tar(files, { mtime = Math.floor(Date.now() / 1000) } = {}) {
  const encoder = new TextEncoder();
  const parts = [];
  const header = (name, size, type) => {
    const h = new Uint8Array(512);
    const put = (at, length, text) => h.set(encoder.encode(text).subarray(0, length), at);
    const octal = (value, length) => value.toString(8).padStart(length - 1, "0") + "\0";
    h.set(name.subarray(0, 100), 0);
    put(100, 8, octal(0o644, 8));
    put(108, 8, octal(0, 8));
    put(116, 8, octal(0, 8));
    put(124, 12, octal(size, 12));
    put(136, 12, octal(mtime, 12));
    h.fill(32, 148, 156); // the checksum is summed with its own field as spaces
    h[156] = type.charCodeAt(0);
    put(257, 8, "ustar  \0"); // GNU's magic, which goes with its long names
    put(265, 32, "root");
    put(297, 32, "root");
    let sum = 0;
    for (const b of h) sum += b;
    put(148, 8, sum.toString(8).padStart(6, "0") + "\0 ");
    return h;
  };
  const entry = (name, bytes, type) => {
    if (bytes.length > 0o77777777777) throw new RangeError("a file over 8 GiB does not fit a tar header");
    parts.push(header(name, bytes.length, type), bytes, new Uint8Array((512 - (bytes.length % 512)) % 512));
  };
  for (const { path, bytes } of files) {
    const name = encoder.encode(path);
    if (name.length > 100) {
      const long = new Uint8Array(name.length + 1);
      long.set(name);
      entry(encoder.encode("././@LongLink"), long, "L");
    }
    entry(name, bytes, "0");
  }
  parts.push(new Uint8Array(1024));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/**
 * Every file of a TeX Live package's container (`<package>.tar.xz`), by its
 * name: what the tab's engine takes for a file its packs lack. The same
 * answer as the machine's unpacking (src/tex/files.js containerFiles()) --
 * the container's own tlpkg/ left out, the first file of a name kept -- with
 * the xz decoded in the page (src/tex/xz.js), so no machine is needed.
 */
export function containerFilesInPage(xzBytes) {
  const files = new Map();
  for (const [path, data] of untar(unxz(xzBytes))) {
    if (path.startsWith("tlpkg/")) continue;
    const name = path.split("/").pop();
    if (name && !files.has(name)) files.set(name, data);
  }
  return files;
}

/**
 * A tar archive into a name -> bytes map.
 *
 * The bundle and packs are GNU tar with the occasional long-name entry; the
 * engine's namespace is flat, so only names and bytes are kept, and a long
 * name is carried to the next regular entry (type "L"), as the format says.
 * Exported for the tests, which run it against the vendored archives.
 */
export function untar(buffer) {
  const files = new Map();
  const decoder = new TextDecoder();
  let at = 0;
  let longName = null;
  while (at + 512 <= buffer.length) {
    const header = buffer.subarray(at, at + 512);
    if (header.every((b) => b === 0)) break;
    // TextDecoder, not Uint8Array.toString: the latter ignores its arguments
    // and answers comma-separated numbers. gunzipSync's Buffer hid this until
    // the same reader met the browser DecompressionStream's plain Uint8Array.
    const text = (from, to) => {
      let end = from;
      while (end < to && header[end] !== 0) end++;
      return decoder.decode(header.subarray(from, end));
    };
    const name = text(0, 100);
    const size = parseInt(text(124, 136).trim() || "0", 8);
    const type = String.fromCharCode(header[156] || 48);
    const prefix = text(345, 500);
    const body = buffer.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") { longName = decoder.decode(body).replace(/\0.*$/s, ""); continue; }
    if (type === "x") continue;
    const path = longName || (prefix ? `${prefix}/${name}` : name);
    longName = null;
    if (type === "0" || type === "\0" || type === "7") files.set(path.replace(/^\.\//, ""), new Uint8Array(body));
  }
  return files;
}