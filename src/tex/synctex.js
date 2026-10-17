// Reading synctex, so a click in the editor can find its place in the PDF,
// and a click in the PDF its place in the editor.
//
// pdflatex -synctex=1 writes a gzipped record of where every piece of text
// landed on the page. The format is a file table, then a box tree whose
// records carry (page, line, x, y). The numbers are in scaled points --
// 1/65536 of a TeX point -- with the origin at the page's bottom left, which
// is the opposite corner and a different unit from what a PDF viewer deals
// in. That conversion belongs to whoever places a cursor or a highlight, so
// everything here stays in synctex's own units and this file only answers
// where the text is.
//
// Grounded in a file pdflatex actually wrote (MiKTeX 25.4, the fixture under
// testdata). Two habits fall out of reading real output: the second field of
// an anchor is the source line (checked against the fixture: the section
// heading, the paragraph and the overfull box appear at their own lines), and
// the `!n` records are byte offsets used for seeking, which a whole-file parse
// has no use for and skips.

/** One synctex unit is one scaled point: TeX points times 2^16. */
export const SP_PER_POINT = 65536;

/**
 * Decompress a .synctex.gz. Uses the platform's own inflate -- Decompression
 * Stream exists in browsers and in Node -- so nothing is vendored for this.
 *
 * @param {Uint8Array} bytes
 * @returns {Promise<Uint8Array>}
 */
export async function gunzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Parse a .synctex.gz straight from the bytes a compile pulled out of the
 * guest. Gunzips only when the stream is actually gzip -- a hand-written or
 * uncompressed transcript still parses -- so a caller does not have to know
 * which it has.
 *
 * @param {Uint8Array} bytes
 * @returns {Promise<ReturnType<typeof parse>>}
 */
export async function parseBytes(bytes) {
  const gzipMagic = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  const text = new TextDecoder().decode(gzipMagic ? await gunzip(bytes) : bytes);
  return parse(text);
}

/**
 * Parse a synctex transcript.
 *
 * @param {string} text the decompressed contents
 * @returns {{
 *   files: Record<string, string>,
 *   anchors: Array<{page: number, line: number, x: number, y: number}>,
 *   marks: Array<{page: number, line: number, x: number, y: number, kind: string}>
 * }}
 */
export function parse(text) {
  const files = {};
  const anchors = [];
  const marks = [];

  for (const raw of (text || "").split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line) continue;

    const input = line.match(/^Input:(\d+):(.*)$/);
    if (input) {
      files[input[1]] = input[2];
      continue;
    }

    // An anchor is where a line of text begins: (page,line:x,y:tagx,tagy,horiz
    const anchor = line.match(/^\((\d+),(\d+):(-?\d+),(-?\d+):/);
    if (anchor) {
      const record = {
        page: Number(anchor[1]),
        line: Number(anchor[2]),
        x: Number(anchor[3]),
        y: Number(anchor[4])
      };
      anchors.push(record);
      marks.push({ ...record, kind: "anchor" });
      continue;
    }

    // Glyphs, kerns and the rest of the nodes: g1,3:8799518,8865054. They
    // carry the same page and line as the material around them, and being
    // denser than anchors they are what a click in the PDF lands on.
    const node = line.match(/^([a-z])(\d+),(\d+):(-?\d+),(-?\d+)/);
    if (node) {
      marks.push({
        kind: node[1],
        page: Number(node[2]),
        line: Number(node[3]),
        x: Number(node[4]),
        y: Number(node[5])
      });
    }
  }

  return { files, anchors, marks };
}

/**
 * Editor to PDF: the anchor at or before a source line.
 *
 * A line with nothing typeset on it -- a blank line, a comment -- has no
 * anchor of its own, and pointing at the nearest line above is what every
 * editor does rather than refusing to jump.
 *
 * @param {{anchors: Array}} doc
 * @param {number} line 1-based source line
 * @returns {{page: number, line: number, x: number, y: number}|null}
 */
export function toPdfPoint(doc, line) {
  let best = null;
  for (const anchor of doc.anchors) {
    if (anchor.line > line) continue;
    // Nearest preceding; ties go to the earlier page, which keeps a jump
    // inside the page the line was typeset on.
    if (!best || anchor.line > best.line ||
        (anchor.line === best.line && anchor.page < best.page)) {
      best = anchor;
    }
  }
  return best;
}

/**
 * PDF to editor: the record nearest a point on a page.
 *
 * Text runs along a line, so being at the right height matters more than
 * being at the right width: a click at the end of a long paragraph should
 * still find that paragraph, not whatever sits below it. The score weights
 * the vertical distance more heavily for that reason.
 *
 * @param {{marks: Array}} doc
 * @param {number} page 1-based page number
 * @param {number} x in synctex units, from the page's left, bottom origin
 * @param {number} y in synctex units, from the page's bottom
 * @returns {{page: number, line: number, x: number, y: number, kind: string}|null}
 */
export function fromPdfPoint(doc, page, x, y) {
  let best = null;
  let bestScore = Infinity;
  for (const mark of doc.marks) {
    if (mark.page !== page) continue;
    const dx = mark.x - x;
    const dy = mark.y - y;
    const score = dx * dx + dy * dy * 4;
    if (score < bestScore) {
      bestScore = score;
      best = mark;
    }
  }
  return best;
}

/**
 * Synctex units as TeX points, for whoever needs a number to put on screen.
 * The origin stays where synctex puts it: left, bottom.
 */
export function toPoints(record) {
  return { x: record.x / SP_PER_POINT, y: record.y / SP_PER_POINT };
}
