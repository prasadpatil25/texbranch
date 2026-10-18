// Reading synctex, so a click in the editor can find its place in the PDF,
// and a click in the PDF its place in the editor.
//
// pdflatex -synctex=1 writes a gzipped record of where every piece of text
// landed on the page. The format is a file table, then a box tree whose
// records carry (page, line, x, y). The numbers are in scaled points --
// 1/65536 of a TeX point -- with the origin at the page's top left and y
// growing downward, DVI's own orientation; the fixture shows a one-page
// article's heading above its paragraph at the smaller y. A PDF viewer
// counts y the opposite way, from the bottom up, so placing a cursor or a
// highlight is a flip plus the unit conversion. Everything here stays in
// synctex's own units and this file only answers where the text is.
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
 *   anchors: Array<{page: number, line: number, x: number, y: number, tag: number|null}>,
 *   marks: Array<{page: number|null, line: number, x: number, y: number, tag: number|null, kind: string}>
 * }}
 */
export function parse(text) {
  const files = {};
  const anchors = [];
  const marks = [];

  // The content is a tree drawn with bracket pairs: `{tag` a vertical box,
  // `[tag,line:` a horizontal box record, `(page,line:` an anchored record,
  // each closed by its own bracket character. The innermost open box names
  // the input file a record came from -- that is what lets a click in the PDF
  // open the chapter it landed in instead of the file already on screen.
  const stack = [];
  let page = null;

  const topTag = () => {
    for (let i = stack.length - 1; i >= 0; i--) {
      if (stack[i].tag !== null) return stack[i].tag;
    }
    return null;
  };
  const close = (bracket) => {
    for (let i = stack.length - 1; i >= 0; i--) {
      if (stack[i].bracket === bracket) { stack.length = i; return; }
    }
  };

  for (const raw of (text || "").split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line) continue;

    const input = line.match(/^Input:(\d+):(.*)$/);
    if (input) {
      files[input[1]] = input[2];
      continue;
    }

    const first = line[0];
    if (first === "}") { close("{"); continue; }
    if (first === "]") { close("["); continue; }
    if (first === ")") { close("("); continue; }
    if (first === "{") {
      const tag = line.slice(1).match(/^(\d+)/);
      stack.push({ bracket: "{", tag: tag ? Number(tag[1]) : null });
      continue;
    }

    // A horizontal box: `[tag,line:x,y:...`. It names the file it belongs to.
    const hbox = line.match(/^\[(\d+),/);
    if (hbox) {
      stack.push({ bracket: "[", tag: Number(hbox[1]) });
      continue;
    }

    // An anchored record: `(page,line:x,y:...`. This is where a source line
    // begins on a page, and the page every record after it belongs to.
    const anchor = line.match(/^\((\d+),(\d+):(-?\d+),(-?\d+):/);
    if (anchor) {
      page = Number(anchor[1]);
      const record = {
        page,
        line: Number(anchor[2]),
        x: Number(anchor[3]),
        y: Number(anchor[4]),
        tag: topTag()
      };
      anchors.push(record);
      marks.push({ ...record, kind: "anchor" });
      stack.push({ bracket: "(", tag: record.tag });
      continue;
    }

    // Glyphs, kerns and the rest: `g1,3:8799518,8865054`. The two leading
    // numbers are the file tag and the source line -- not the page, which
    // comes from the anchored record the material sits under. Reading the tag
    // as the page is how a click on page seven's text used to match a mark
    // filed under page one.
    const node = line.match(/^([a-z])(\d+),(\d+):(-?\d+),(-?\d+)/);
    if (node) {
      marks.push({
        kind: node[1],
        page,
        line: Number(node[3]),
        x: Number(node[4]),
        y: Number(node[5]),
        tag: Number(node[2])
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
 * editor does rather than refusing to jump. When the caller knows which
 * input file the line is in, `tag` restricts the search to that file's
 * anchors: line numbers are per-file, and a chapter's line 300 is not the
 * document's line 300.
 *
 * @param {{anchors: Array}} doc
 * @param {number} line 1-based source line
 * @param {number|null} [tag] restrict to anchors from this input file
 * @returns {{page: number, line: number, x: number, y: number}|null}
 */
export function toPdfPoint(doc, line, tag = null) {
  let best = null;
  for (const anchor of doc.anchors) {
    if (tag !== null && anchor.tag !== tag) continue;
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
 * The input tag whose file is `name` -- the project-relative name the
 * editor has open. Inputs are recorded the way the compiler opened them,
 * `main.tex` or `./chapters/intro.tex` or an absolute path for a file
 * fetched from texmf, so the match is by path suffix and the first match
 * in input order wins.
 *
 * @param {{files: Record<string, string>}} doc
 * @param {string|null} name
 * @returns {number|null}
 */
export function tagForFile(doc, name) {
  if (!doc || !name) return null;
  const wanted = name.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
  for (const [tag, path] of Object.entries(doc.files || {})) {
    const normalized = path.replace(/\\/g, "/");
    if (normalized === wanted || normalized.endsWith(`/${wanted}`)) return Number(tag);
  }
  return null;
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
 * @param {number} x in synctex units, from the page's left
 * @param {number} y in synctex units, from the page's top, downward
 * @returns {{page: number, line: number, x: number, y: number, tag: number|null, kind: string}|null}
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
 * The origin stays where synctex puts it: left, top.
 */
export function toPoints(record) {
  return { x: record.x / SP_PER_POINT, y: record.y / SP_PER_POINT };
}
