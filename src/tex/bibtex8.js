// pdfTeX writes a citation key's non-ASCII bytes into the .aux as ^^xx
// (sünkel becomes s^^c3^^bcnkel). BibTeX8's --8bit mode takes the ^^ form
// literally, so it looks for a key the .bib does not have and prints an
// undefined citation. Decode the high bytes before BibTeX runs; XeTeX writes
// raw UTF-8, so its .aux needs nothing.

const HEX = /[0-9a-fA-F]/;

/**
 * Replace ^^xx forms whose byte is 0x80 or above with that byte. Control
 * escapes such as ^^M are left to BibTeX/TeX.
 */
export function decodeCaretEscapes(bytes) {
  let changed = false;
  const out = [];
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x5e && bytes[i + 1] === 0x5e
        && HEX.test(String.fromCharCode(bytes[i + 2]))
        && HEX.test(String.fromCharCode(bytes[i + 3]))) {
      const value = parseInt(String.fromCharCode(bytes[i + 2], bytes[i + 3]), 16);
      if (value >= 0x80) {
        out.push(value);
        i += 3;
        changed = true;
        continue;
      }
    }
    out.push(bytes[i]);
  }
  return changed ? Uint8Array.from(out) : null;
}
