// The PDF viewer's arithmetic, apart from pdf.js and the DOM.
//
// The page used to draw one page at a time on one canvas, at a fixed scale
// (1.6), at one device pixel per canvas pixel -- blurry on any high-density
// screen -- and every compile sent the reader back to page 1. Two quick
// clicks on "next" started two renders on the same canvas, which pdf.js
// refuses. Overleaf's viewer is the shape wanted instead: every page in one
// scrolling column, drawn only near the viewport, zoomed by steps or fitted
// to the pane's width, searched, and left where the reader was when a
// compile replaces the document.
//
// What can be decided without a browser lives here: how big each page is
// and where it sits in the column, which page the reader is looking at and
// how to put them back there after a recompile, the zoom steps, and the text
// search over pdf.js text items. The page wires these to pdf.js.

/** Zoom levels the buttons step through, as CSS pixels per PDF point. */
export const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];

/** The vertical gap between pages and the padding around the column, CSS px. */
export const PAGE_GAP = 12;
export const COLUMN_PADDING = 12;

export function clampZoom(scale) {
  return Math.min(ZOOM_STEPS[ZOOM_STEPS.length - 1], Math.max(ZOOM_STEPS[0], scale));
}

/**
 * The next zoom step in a direction from wherever the scale is now. A fitted
 * scale sits between steps (fit-width is whatever the pane allows), so
 * zooming in from 1.38 goes to 1.5, not to the step after the one below it.
 */
export function stepZoom(scale, direction) {
  const epsilon = 1e-6;
  if (direction > 0) return ZOOM_STEPS.find((s) => s > scale + epsilon) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1];
  return [...ZOOM_STEPS].reverse().find((s) => s < scale - epsilon) ?? ZOOM_STEPS[0];
}

/**
 * The scale at which the widest page fills the pane's width, padding and a
 * scrollbar's worth of slack taken off, so fitting never adds a horizontal
 * scrollbar of its own.
 */
export function fitWidth(pageWidths, containerWidth, { padding = COLUMN_PADDING, scrollbar = 16 } = {}) {
  const widest = Math.max(...pageWidths, 1);
  const room = Math.max(containerWidth - 2 * padding - scrollbar, 50);
  return clampZoom(room / widest);
}

/**
 * Where every page sits in the column at a scale: its top and its size in
 * CSS pixels. Page sizes are PDF points (a viewport at scale 1).
 *
 * @param {Array<{width: number, height: number}>} sizes
 * @returns {{tops: number[], heights: number[], widths: number[], total: number}}
 */
export function layout(sizes, scale, { gap = PAGE_GAP, padding = COLUMN_PADDING } = {}) {
  const tops = [];
  const heights = [];
  const widths = [];
  let y = padding;
  for (const size of sizes) {
    tops.push(y);
    const height = Math.round(size.height * scale);
    heights.push(height);
    widths.push(Math.round(size.width * scale));
    y += height + gap;
  }
  return { tops, heights, widths, total: sizes.length ? y - gap + padding : 0 };
}

/**
 * The page under a vertical position, as an index. A position in the gap
 * after a page belongs to that page.
 */
export function pageAtY(y, { tops }) {
  if (!tops.length) return -1;
  let low = 0;
  let high = tops.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (tops[mid] <= y) low = mid;
    else high = mid - 1;
  }
  return low;
}

/** The page the reader is looking at: the one under the viewport's middle. */
export function currentPage(scrollTop, viewportHeight, geometry) {
  return pageAtY(scrollTop + viewportHeight / 2, geometry);
}

/**
 * Where the reader is, in terms that survive a new document and a new zoom:
 * the page at the top of the viewport and how far down it they are (a
 * fraction of its height). Pixels do not survive either change; a page and a
 * fraction of it do, as long as the page still exists.
 */
export function anchorAt(scrollTop, geometry) {
  const page = pageAtY(scrollTop, geometry);
  if (page < 0) return { page: 0, fraction: 0 };
  const height = geometry.heights[page] || 1;
  const fraction = Math.min(1, Math.max(0, (scrollTop - geometry.tops[page]) / height));
  return { page, fraction };
}

/** The scroll position that puts an anchor back, clamped to the pages there are. */
export function scrollFor(anchor, geometry) {
  if (!geometry.tops.length) return 0;
  const page = Math.min(Math.max(anchor.page, 0), geometry.tops.length - 1);
  // A document that lost pages: the reader lands at the top of what is now
  // the last page, not part-way into it.
  const fraction = page === anchor.page ? anchor.fraction : 0;
  return Math.round(geometry.tops[page] + fraction * geometry.heights[page]);
}

/** The pages within `margin` viewport heights of the viewport, as indices. */
export function pagesNear(scrollTop, viewportHeight, geometry, margin = 1) {
  if (!geometry.tops.length) return [];
  const from = scrollTop - margin * viewportHeight;
  const to = scrollTop + viewportHeight + margin * viewportHeight;
  const first = Math.max(0, pageAtY(from, geometry));
  const near = [];
  for (let i = first; i < geometry.tops.length && geometry.tops[i] <= to; i++) {
    if (geometry.tops[i] + geometry.heights[i] >= from) near.push(i);
  }
  return near;
}

/**
 * Text search over pdf.js text items.
 *
 * A PDF has no running text, only positioned items -- a word, a run of a
 * line, sometimes one glyph -- so a phrase can cross items, and a line break
 * is an item boundary with no space in it. Each page's items are joined as
 * they stand, with a space for each line end (pdf.js marks them hasEOL),
 * whitespace runs are collapsed, and case is folded; the query gets the same
 * treatment. Every match comes back as the item spans it covers, which is
 * what a highlight is drawn from.
 *
 * @param {Array<Array<{str: string}>>} pages text items per page
 * @param {string} query
 * @returns {Array<{page: number, spans: Array<{item: number, from: number, to: number}>}>}
 */
export function searchPages(pages, query) {
  const needle = normalize(query);
  if (!needle) return [];
  const matches = [];
  pages.forEach((items, page) => {
    const { text, map } = flatten(items);
    const haystack = text.toLowerCase();
    let at = haystack.indexOf(needle);
    while (at !== -1) {
      matches.push({ page, spans: spansFor(map, at, at + needle.length) });
      at = haystack.indexOf(needle, at + Math.max(needle.length, 1));
    }
  });
  return matches;
}

function normalize(text) {
  return String(text || "").replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * One page's items as a string, and for each character of it the item and
 * offset it came from (null for an inserted space).
 */
function flatten(items) {
  let text = "";
  const map = [];
  const push = (ch, item, offset) => {
    if (/\s/.test(ch)) {
      if (text.endsWith(" ") || !text.length) return;
      ch = " ";
    }
    text += ch;
    map.push(item === null ? null : { item, offset });
  };
  // Items join with nothing between them, as pdf.js's own find does: a word
  // kerned into "Hel" and "lo" is two items with no space, and putting one
  // there would make "Hello" unfindable. Only a line end (hasEOL) is a space.
  items.forEach((entry, item) => {
    const str = entry && typeof entry.str === "string" ? entry.str : "";
    for (let offset = 0; offset < str.length; offset++) push(str[offset], item, offset);
    if (entry && entry.hasEOL) push(" ", null, 0);
  });
  return { text, map };
}

function spansFor(map, start, end) {
  const spans = [];
  for (let i = start; i < end; i++) {
    const at = map[i];
    if (!at) continue;
    const last = spans[spans.length - 1];
    if (last && last.item === at.item && last.to === at.offset) last.to = at.offset + 1;
    else spans.push({ item: at.item, from: at.offset, to: at.offset + 1 });
  }
  return spans;
}
