// Pure archive helpers shared by the two WASM lanes.
//
// Tectonic's bundle and BusyTeX's extra pack travel as gzipped GNU tar. These
// functions only decode the platform's own bytes: the browser and Node 22 both
// have DecompressionStream("gzip"), and the engine namespaces are flat, so a
// path is reduced to its name and stored with its bytes. The tar reader carries
// a long name (type "L") to the next regular entry, which is what GNU tar
// writes for paths over the 100-byte header field.

/**
 * Gunzip in the platform, not in a WASM decode of our own.
 */
export async function gunzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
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