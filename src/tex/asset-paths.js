// Where spikes/tex/ is fetched from, without a top-level await: the half of
// assets.js (its header says why the base moves) that a service worker can
// load. assets.js re-exports it and awaits the base for the pages.

export const ROOT = new URL("../../", import.meta.url);
/** The pages' folder: IMAGE and PROFILE paths are relative to it ("../spikes/..."). */
const APP = new URL("app/", ROOT);
const MOVABLE = "spikes/tex/";

/**
 * The asset base for a page served from `hostname`, from the config's
 * "assets" map; null when the map has none for it (or is not a map), which
 * keeps every asset beside the app.
 */
export function assetBaseFor(config, hostname) {
  const map = config && typeof config === "object" ? config.assets : null;
  if (!map || typeof map !== "object" || !hostname) return null;
  const base = map[hostname];
  if (typeof base !== "string" || !base) return null;
  try {
    const url = new URL(base);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.href.endsWith("/") ? url.href : `${url.href}/`;
  } catch {
    return null;
  }
}

/**
 * A path relative to the pages' folder, as fetched: under the asset base when
 * one is set and the path is under spikes/tex/, beside the app otherwise.
 * Always absolute.
 */
export function resolveAsset(path, base = null) {
  const local = new URL(path, APP);
  const rel = local.href.startsWith(ROOT.href) ? local.href.slice(ROOT.href.length) : null;
  if (base && rel !== null && rel.startsWith(MOVABLE)) return new URL(rel, base).href;
  return local.href;
}

/**
 * A fetch of the TeX Live mirror (its index, a container): the browser's copy
 * is asked about again every time, with its ETag, and an unchanged file is a
 * 304 with no body. The asset host sends no Cache-Control, so a browser kept
 * a copy as long as it chose -- about a tenth of its age -- and after the
 * mirror was replaced on the live site the page went on reading the index of
 * eleven days before, which named no container for algorithm.sty, for a day.
 */
export function mirrorFetch(url, fetchImpl = globalThis.fetch) {
  return fetchImpl(url, { cache: "no-cache" });
}

/**
 * assets.json beside the app, read for the hostname a page or a worker is
 * served from; null when there is none, or no location to ask from.
 */
export async function loadAssetBase(where = globalThis.location) {
  if (!where || !where.hostname) return null;
  try {
    const response = await fetch(new URL("assets.json", ROOT), { cache: "no-cache" });
    if (!response.ok) return null;
    return assetBaseFor(await response.json(), where.hostname);
  } catch {
    return null;
  }
}
