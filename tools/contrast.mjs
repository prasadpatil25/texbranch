// Colour contrast, as a page shows it: WCAG 2.2 AA's ratios for every
// visible piece of text (1.4.3) and every icon (1.4.11) on the page.
//
// contrastAudit() runs in the page (the smoke tests hand it over as source,
// `(${contrastAudit})(options)`), so it reads what the browser computed:
// each text's colour, faded by every opacity above it, against the
// background its ancestors paint, see-through layers blended down to the
// first opaque one (or the page's canvas). A computed colour may be any CSS
// colour (color-mix(), oklch()), so each is read back through a canvas
// rather than parsed. Text needs 4.5:1, or 3:1 at 24px, or 18.66px bold;
// an icon (an svg's stroke or fill) needs 3:1. What WCAG exempts is left
// out: disabled controls and hidden text. Text over a gradient is judged
// against each of its colour stops, the worst deciding; text over an image
// is reported apart (`unknown`), since no one colour is behind it.
//
// Its limits, said plainly: a background painted by an element that is not
// an ancestor -- an absolutely placed layer under the text -- is not seen,
// and the blending of a faded subtree is approximated by fading the text
// alone. Hover and focus colours are audited only where the caller forces
// those states (CSS.forcePseudoState) before asking.

/**
 * @param {{root?: string, minRatio?: number}} [options] `root` limits the audit to one part of the page
 * @returns {{checked: number, failures: Array<object>, unknown: Array<object>, colours: Object<string,string>}}
 */
export function contrastAudit({ root = "body" } = {}) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const cache = new Map();
  /** Any CSS colour as [r, g, b, a], through the canvas. */
  const rgba = (colour) => {
    if (cache.has(colour)) return cache.get(colour);
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "rgba(0, 0, 0, 0)";
    ctx.fillStyle = colour;
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    const out = [d[0], d[1], d[2], d[3] / 255];
    cache.set(colour, out);
    return out;
  };
  const over = (top, bottom) => [0, 1, 2].map((i) => top[i] * top[3] + bottom[i] * (1 - top[3])).concat(1);
  const channel = (v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const luminance = (c) => 0.2126 * channel(c[0]) + 0.7152 * channel(c[1]) + 0.0722 * channel(c[2]);
  const ratio = (a, b) => { const x = luminance(a), y = luminance(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const hex = (c) => "#" + c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");

  const rootStyle = getComputedStyle(document.documentElement);
  // The canvas behind a page that paints no background of its own.
  const canvasColour = /dark/.test(rootStyle.colorScheme) && !/light/.test(rootStyle.colorScheme) ? [18, 18, 18, 1] : [255, 255, 255, 1];

  /**
   * The colours behind `el`: one, or a gradient's stops each blended onto
   * what is under it (the text must hold against every one); null when an
   * image is behind it.
   */
  function backgroundOf(el) {
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const s = getComputedStyle(e);
      if (s.backgroundImage && s.backgroundImage !== "none") {
        if (/url\(/.test(s.backgroundImage)) return null;
        const stops = s.backgroundImage.match(/rgba?\([^)]*\)|color\([^)]*\)|oklch\([^)]*\)|oklab\([^)]*\)/g);
        if (!stops) return null;
        layers.push(stops.map(rgba));
        if (stops.every((stop) => rgba(stop)[3] >= 1)) break;
        continue;
      }
      const c = rgba(s.backgroundColor);
      if (c[3] > 0) { layers.push([c]); if (c[3] >= 1) break; }
    }
    let colours = [canvasColour];
    for (const layer of layers.reverse()) colours = layer.flatMap((c) => colours.map((under) => over(c, under)));
    return colours;
  }
  function opacityOf(el) {
    let o = 1;
    for (let e = el; e; e = e.parentElement) o *= Number(getComputedStyle(e).opacity);
    return o;
  }
  function visible(el) {
    if (!el.getClientRects().length) return false;
    const s = getComputedStyle(el);
    if (s.visibility !== "visible" || s.display === "none") return false;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    return opacityOf(el) > 0.05;
  }
  function pathOf(el) {
    const parts = [];
    for (let e = el; e && e !== document.body && parts.length < 4; e = e.parentElement) {
      let p = e.tagName.toLowerCase();
      if (e.id) { parts.unshift(`${p}#${e.id}`); break; }
      const cls = [...e.classList].filter((c) => !/^cm-|^ͼ/.test(c) || parts.length === 0).slice(0, 2);
      if (cls.length) p += "." + cls.join(".");
      parts.unshift(p);
    }
    return parts.join(" > ");
  }
  const disabled = (el) => !!el.closest(":disabled, [aria-disabled='true'], .disabled, [inert]");

  const failures = [];
  const unknown = [];
  const colours = {};
  let checked = 0;
  function judge(el, kind, sample, colourText, need) {
    const backgrounds = backgroundOf(el);
    const path = pathOf(el);
    if (!backgrounds) { unknown.push({ kind, path, sample }); return; }
    let fg = rgba(colourText);
    const o = opacityOf(el);
    if (o < 1) fg = [fg[0], fg[1], fg[2], fg[3] * o];
    // Against each colour behind it (a gradient's every stop): the worst decides.
    let worst = null;
    for (const bg of backgrounds) {
      const seen = over(fg, bg);
      const r = ratio(seen, bg);
      if (!worst || r < worst.r) worst = { r, seen, bg };
    }
    checked++;
    colours[`${kind} ${path} ${sample}`] = `${hex(worst.seen)} on ${hex(worst.bg)}`;
    if (worst.r + 1e-9 < need) failures.push({ kind, path, sample, fg: hex(worst.seen), bg: hex(worst.bg), ratio: Math.round(worst.r * 100) / 100, need });
  }

  const scope = document.querySelector(root) || document.body;
  for (const el of scope.querySelectorAll("*")) {
    if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|OPTION|TITLE|HEAD|META|LINK)$/.test(el.tagName)) continue;
    if (el.closest("svg") && el.tagName.toLowerCase() !== "svg") continue;
    if (!visible(el)) continue;
    const s = getComputedStyle(el);
    const size = parseFloat(s.fontSize);
    const weight = Number(s.fontWeight) || 400;
    const need = size >= 24 || (size >= 18.66 && weight >= 700) ? 3 : 4.5;
    if (el.tagName === "svg" || el.tagName === "SVG") {
      if (disabled(el)) continue;
      const stroke = s.stroke && s.stroke !== "none" ? s.stroke : null;
      const fill = s.fill && s.fill !== "none" ? s.fill : null;
      const paint = stroke || fill;
      if (paint && rgba(paint)[3] > 0 && !/url\(/.test(paint)) judge(el, "icon", el.getAttribute("aria-label") || el.closest("[title]")?.title || "svg", paint, 3);
      continue;
    }
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) {
      if (disabled(el) || /^(checkbox|radio|range|color|file|hidden|submit|button|image)$/.test(el.type)) {
        if (!(el.tagName === "INPUT" && /^(submit|button)$/.test(el.type) && !disabled(el))) continue;
      }
      const value = el.tagName === "SELECT" ? (el.selectedOptions[0]?.textContent || "") : el.value;
      if (value.trim()) judge(el, "text", value.trim().slice(0, 40), s.color, need);
      else if (el.placeholder) judge(el, "placeholder", el.placeholder.slice(0, 40), getComputedStyle(el, "::placeholder").color, need);
      continue;
    }
    const own = [...el.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim()).map((n) => n.textContent.trim()).join(" ");
    if (!own || disabled(el)) continue;
    judge(el, "text", own.slice(0, 40), s.color, need);
  }
  return { checked, failures, unknown, colours };
}

/**
 * contrastAudit() in the light theme and the dark, switched as the page
 * switches them -- tex.js's applyTheme() where the smoke tests expose it
 * (window.__smoke.theme: it retints CodeMirror too), else the root's
 * data-theme -- and put back as it was. `evaluate` runs an expression in
 * the page and resolves its value.
 * @returns {Promise<{checked: number, found: string[]}>} `found`: each text or icon short of AA, said in a line
 */
export async function auditBothThemes(evaluate, { root = "body", settle = 150 } = {}) {
  const was = await evaluate(`window.__smoke && window.__smoke.theme ? { editor: window.__smoke.theme.choice } : { attr: document.documentElement.dataset.theme ?? null }`);
  const setTheme = (mode) => evaluate(`(() => { const m = ${JSON.stringify(mode)};
    if (window.__smoke && window.__smoke.theme) { window.__smoke.theme.choice = m; window.__smoke.applyTheme(); }
    else if (m) document.documentElement.dataset.theme = m; else delete document.documentElement.dataset.theme; return true; })()`);
  const found = [];
  let checked = 0;
  for (const mode of ["light", "dark"]) {
    await setTheme(mode);
    await new Promise((r) => setTimeout(r, settle));
    const audit = await evaluate(`(${contrastAudit})(${JSON.stringify({ root })})`);
    checked += audit.checked;
    found.push(...audit.failures.map((f) => `${mode}: ${f.path} "${f.sample}" ${f.fg} on ${f.bg} is ${f.ratio}:1, needs ${f.need}`),
      ...audit.unknown.map((u) => `${mode}: ${u.path} "${u.sample}" over an image`));
  }
  await setTheme("editor" in was ? was.editor : was.attr);
  return { checked, found };
}
