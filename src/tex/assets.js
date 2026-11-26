// Where the large assets are fetched from.
//
// The TeX image (as zstd parts), the saved machine, BusyTeX and the TeX Live
// mirror's index and containers are about 1.6 GB, gitignored, and live under
// spikes/tex/. Served by serve.py they sit beside the app. A static host
// cannot carry them -- GitHub Pages publishes at most 1 GB, and git refuses
// a file over 100 MB -- so a deployment keeps them on a host of their own
// (an object store with CORS) and says where in assets.json at the root:
//
//   { "assets": { "you.github.io": "https://assets.example.org/rrd/" } }
//
// keyed by the hostname the page is served from, so a committed file leaves
// localhost alone. The base is the root of the same layout: spikes/tex/... under
// it, as tools/stage-assets.mjs writes it. Only paths under spikes/tex/ move;
// the code, vendor/ and the kernel are the app's.
//
// What moves is where a file is fetched from, never what it is called. A
// machine's manifest records its base as IMAGE.url ("../spikes/tex/image/
// tex-disk.img"), and boot compares that string: rewriting it would make
// every branch built on the image look built on something else.
//
// The asset host's files run in the app's origin -- BusyTeX's scripts in its
// workers, the image as the machine's disk -- so it is trusted as the app is.
// That is why the base comes from a file in the repository and never from the
// URL: a link carrying ?assets= would be a way to run someone's code here.

const ROOT = new URL("../../", import.meta.url);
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
 * How v86 would name the parts of a part-file disk at `url`: it splits the
 * URL at the leftmost match of /\.[^\.]+(\.zst)?$/ and asks for
 * `<basename>-<start>-<end><extension>`.
 */
export function v86PartNaming(url) {
  const m = /\.[^\.]+(\.zst)?$/.exec(url);
  return m ? { basename: url.slice(0, m.index), extension: m[0] } : { basename: url, extension: "" };
}

/**
 * The URL to hand v86 for the image's parts, or null when v86 would name
 * them wrongly. A dot before the file name -- a dotted host, "../" -- is
 * where v86's pattern matches first, and every part then 404'd, which v86
 * retries forever. Beside the app the parts are tex-disk-<start>-<end>.zst
 * under a path-absolute URL with no other dot; on an asset host, whose name
 * has dots, they are tex-disk-<start>-<end>.img.zst, a double extension the
 * pattern matches whole before it can reach back to the host.
 *
 * @param {string} href the parts' absolute URL, ending tex-disk.zst
 * @param {string} pageOrigin
 */
export function partsUrl(href, pageOrigin) {
  const url = new URL(href);
  // Named right when the match lies inside the file name: no "/" in it.
  const usable = (candidate) => {
    const { extension } = v86PartNaming(candidate);
    return !!extension && !extension.includes("/");
  };
  if (url.origin === pageOrigin && url.search === "" && usable(url.pathname)) return url.pathname;
  const remote = url.href.replace(/\.zst$/, ".img.zst");
  if (url.origin !== pageOrigin && url.search === "" && /\.img\.zst$/.test(remote) && usable(remote)) return remote;
  return null;
}

/** assets.json beside the app; nothing when there is none, or no window to ask from. */
async function loadBase() {
  if (typeof location === "undefined" || !location.hostname) return null;
  try {
    const response = await fetch(new URL("assets.json", ROOT), { cache: "no-cache" });
    if (!response.ok) return null;
    return assetBaseFor(await response.json(), location.hostname);
  } catch {
    return null;
  }
}

/** The asset base this page uses, or null for beside the app. Read once, as the module loads. */
export const ASSET_BASE = await loadBase();

/** A path relative to the pages' folder ("../spikes/tex/..."), as this page fetches it. */
export function asset(path) {
  return resolveAsset(path, ASSET_BASE);
}
