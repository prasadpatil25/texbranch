// What an OpenType or TrueType font file says it is, from its own tables.
//
// Tectonic resolves a font the way XeTeX does, through fontconfig, and its
// fontconfig cannot see the engine's virtual filesystem: a document's
// \setmainfont{Inria Sans} names a family no lookup finds. The family's files
// are in the namespace (or on the machine), but which file is the family's
// regular, bold, italic and bold italic face is written inside each file, in
// the `name` table (the family and style a font menu shows) and the `OS/2`
// table (weight class, width class and the italic bit). File names are a
// convention, and conventions differ -- Lato-Regular, texgyretermes-regular,
// FiraMono-Oblique, an Adobe "It" -- so the tables are what is read. A
// collection (.ttc) is left out: fontspec needs a face index to load one.

/** A font file's name and style, or null when it is not a single OpenType/TrueType font. */
export function fontFace(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 12) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint32(0);
  // 0x00010000 and 'true' are TrueType outlines, 'OTTO' CFF.
  if (version !== 0x00010000 && version !== 0x74727565 && version !== 0x4f54544f) return null;
  const tables = new Map();
  const count = view.getUint16(4);
  for (let i = 0; i < count; i++) {
    const at = 12 + i * 16;
    if (at + 16 > bytes.length) return null;
    const tag = String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
    const offset = view.getUint32(at + 8);
    const length = view.getUint32(at + 12);
    if (offset + length > bytes.length) return null;
    tables.set(tag, { offset, length });
  }
  const names = readNames(view, tables.get("name"));
  const family = names.get(16) || names.get(1);
  if (!family) return null;
  const os2 = tables.get("OS/2");
  const head = tables.get("head");
  let weight = 400, width = 5, italic = false;
  if (os2 && os2.length >= 64) {
    weight = view.getUint16(os2.offset + 4);
    width = view.getUint16(os2.offset + 6);
    const selection = view.getUint16(os2.offset + 62);
    // Bit 0 italic, bit 9 oblique (OS/2 version 4 on).
    italic = (selection & 0x1) !== 0 || (selection & 0x200) !== 0;
  } else if (head && head.length >= 46) {
    const style = view.getUint16(head.offset + 44);
    weight = style & 0x1 ? 700 : 400;
    italic = (style & 0x2) !== 0;
  }
  return { family, families: [...new Set([names.get(16), names.get(1)].filter(Boolean))], weight, width, italic };
}

/**
 * The `name` table's strings by name ID, English first: Windows (platform 3,
 * UTF-16BE) in US English, then any Windows or Unicode-platform language,
 * then Macintosh Roman.
 */
function readNames(view, table) {
  const names = new Map();
  if (!table || table.length < 6) return names;
  const base = table.offset;
  const count = view.getUint16(base + 2);
  const strings = base + view.getUint16(base + 4);
  const rank = new Map();
  for (let i = 0; i < count; i++) {
    const at = base + 6 + i * 12;
    if (at + 12 > base + table.length) break;
    const platform = view.getUint16(at);
    const language = view.getUint16(at + 4);
    const id = view.getUint16(at + 6);
    const length = view.getUint16(at + 8);
    const offset = strings + view.getUint16(at + 10);
    if (offset + length > view.byteLength) continue;
    const score = platform === 3 ? (language === 0x409 ? 0 : 1) : platform === 0 ? 2 : platform === 1 ? 3 : 9;
    if (score === 9 || (rank.has(id) && rank.get(id) <= score)) continue;
    let text = "";
    if (platform === 1) {
      for (let k = 0; k < length; k++) text += String.fromCharCode(view.getUint8(offset + k));
    } else {
      for (let k = 0; k + 1 < length; k += 2) text += String.fromCharCode(view.getUint16(offset + k));
    }
    text = text.replace(/\s+/g, " ").trim();
    if (!text) continue;
    names.set(id, text);
    rank.set(id, score);
  }
  return names;
}

/** A family name as fontconfig compares it: case and runs of spaces do not matter. */
export function familyKey(name) {
  return String(name).replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * The four faces fontspec sets up for a family, from the faces the files
 * describe (`faces`: {file, family, families, weight, width, italic}): the
 * upright nearest regular weight, the bold nearest 700 heavier than it, and
 * the italic of each, all of one extension (fontspec appends one) and of
 * normal width where the family has it. null when no file is of the family.
 */
export function familyFaces(faces, family) {
  const key = familyKey(family);
  const own = faces.filter((face) => face.families.some((name) => familyKey(name) === key));
  if (!own.length) return null;
  const extOf = (file) => file.slice(file.lastIndexOf(".")).toLowerCase();
  const nearest = (list, weight) => list.reduce((best, face) =>
    !best || Math.abs(face.weight - weight) < Math.abs(best.weight - weight) ||
    (Math.abs(face.weight - weight) === Math.abs(best.weight - weight) && face.file < best.file) ? face : best, null);
  // One extension: OpenType first, where both are shipped.
  for (const extension of [".otf", ".ttf"]) {
    let set = own.filter((face) => extOf(face.file) === extension);
    if (!set.length) continue;
    const normal = set.filter((face) => face.width === 5);
    if (normal.length) set = normal;
    const upright = set.filter((face) => !face.italic);
    const slanted = set.filter((face) => face.italic);
    const regular = nearest(upright, 400) || nearest(slanted, 400);
    const heavier = (list) => list.filter((face) => face.weight > regular.weight);
    const bold = nearest(heavier(upright), 700);
    const italic = nearest(slanted.filter((face) => face.weight <= regular.weight + 100), 400);
    const boldItalic = nearest(heavier(slanted), 700);
    const stem = (face) => face && face.file.slice(0, -extension.length);
    return {
      extension,
      upright: stem(regular),
      bold: bold && bold !== regular ? stem(bold) : null,
      italic: italic && italic !== regular ? stem(italic) : null,
      boldItalic: boldItalic ? stem(boldItalic) : null
    };
  }
  return null;
}

/**
 * fontspec's own per-family defaults file for a family the engine knows by
 * its files: `\setmainfont{Inria Sans}` (any of fontspec's setters) reads
 * InriaSans.fontspec -- fontspec drops the spaces -- and loads the faces it
 * names as files. A document's own features still apply on top.
 */
export function fontspecFile(family, faces) {
  const features = [
    `Extension=${faces.extension}`,
    `UprightFont=${faces.upright}`,
    faces.bold && `BoldFont=${faces.bold}`,
    faces.italic && `ItalicFont=${faces.italic}`,
    faces.boldItalic && `BoldItalicFont=${faces.boldItalic}`
  ].filter(Boolean);
  return {
    name: fontspecName(family),
    text: `% ${family}, by its files: the engine's fontconfig cannot see them.\n` +
      `\\defaultfontfeatures[${family}]{${features.join(", ")}}\n`
  };
}

/** The file fontspec reads a family's defaults from: its name without spaces, then .fontspec. */
export function fontspecName(family) {
  return `${String(family).replace(/\s+/g, "")}.fontspec`;
}
