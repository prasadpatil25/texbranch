// Files the tab's engine asks for while it runs.
//
// BusyTeX's kpathsea (TeXlyre's build) can ask for a file it does not have in
// the middle of a run: a blocking GET of `<endpoint>/<format>/<name>`, made
// from the compile worker, the answer kept in the engine's memory for the rest
// of the session (a 404 too). Without it, a file BusyTeX's packs lack had to
// be in the project before the compile started: the page scans the sources
// for what they load (texNeeds()) and, for what that misses -- a package a
// package loads, a font's metrics, an encoding, a Lua module -- reads the
// log and compiles again, one failed engine run a round, at most three.
//
// The endpoint is ours, never TeXlyre's server, which would learn every
// package a project loads: a service worker beside the compile worker
// (src/tex/remote-sw.js) answers from the same TeX Live mirror pageTree()
// unpacks, by the same index. Measured in headless Chrome (a spike): the
// compile benchmark's algorithm.sty, algpseudocode.sty and
// algorithmicx.sty arrived inside its first run, 111 lookups for the whole
// compile, 34 ms in the service worker; Lato's .tfm, .vf, .enc and .pfb under
// pdfLaTeX, whose pdftex.map in the pack already names TeX Live's fonts.
//
// This module is the lookup alone, so the suite can run it: which file a
// request means and which package's container carries it.

/** Where the engine's requests go, under the service worker's own folder. */
export const REMOTE_PREFIX = "texlive-remote/";

/** Where the page hears what the service worker fetched: one message a file. */
export const REMOTE_CHANNEL = "rrd-texlive-remote";

/**
 * The service worker answers `<endpoint>ping` with this header. A worker's
 * controller is fixed when the worker is made -- one made before the service
 * worker was active, or from a page loaded with Shift+Reload, has none -- so
 * the compile worker asks before it hands the engine the endpoint
 * (busytex-worker.js): uncontrolled, each of a compile's hundred-odd lookups
 * would go to the network as a 404.
 */
export const REMOTE_HEADER = "x-rrd-texlive-remote";
export const REMOTE_PING = "ping";

/**
 * Register the service worker (remote-sw.js, this folder its scope) and give
 * the endpoint the engine is to ask, or null where there can be none: no
 * service workers, or a registration refused (a browser without module
 * service workers among them). The compile worker still asks (remoteAnswers()).
 */
export async function registerRemote({
  serviceWorker = globalThis.navigator?.serviceWorker,
  url = new URL("./remote-sw.js", import.meta.url)
} = {}) {
  if (!serviceWorker || typeof serviceWorker.register !== "function") return null;
  try {
    const registration = await serviceWorker.register(url, { type: "module" });
    return new URL(REMOTE_PREFIX, registration.scope).href;
  } catch {
    return null;
  }
}

/** Whether the service worker answers `endpoint` for whoever asks (the compile worker). */
export async function remoteAnswers(endpoint, fetchImpl = globalThis.fetch) {
  try {
    const response = await fetchImpl(new URL(REMOTE_PING, endpoint).href, { cache: "no-store" });
    return response.headers.get(REMOTE_HEADER) === "1";
  } catch {
    return false;
  }
}

/**
 * Suffixes kpathsea leaves off for some formats: metrics are asked for as
 * `3/Lato-Regular-T1-TLF`. The numbers are this build's (observed: TeX
 * sources 26, metrics 3, OFM 20, virtual fonts 33, Lua modules 51); a name
 * that already carries its suffix is looked up as it is.
 */
export const FORMAT_SUFFIXES = new Map([
  [3, [".tfm"]],
  [20, [".ofm", ".tfm"]],
  [33, [".vf"]],
  [51, [".lua", ".luc"]]
]);

/**
 * A request's format and file name, from its path below the prefix
 * (`26/algorithm.sty`), or null for anything else. A name with a folder in
 * it is not one the engine asks for.
 */
export function parseRemotePath(rest) {
  const match = /^(\d+)\/([^/]+)$/.exec(String(rest));
  if (!match) return null;
  let name;
  try { name = decodeURIComponent(match[2]); } catch { return null; }
  if (!name || name.includes("/") || name.length > 255) return null;
  return { format: Number(match[1]), name };
}

/**
 * The file a request means, as the owner map names it, or null: the name as
 * asked, else the name with its format's suffix.
 *
 * @param {Map<string, string[]>} map owner.map, parsed
 */
export function remoteFile(map, format, name) {
  if (!map) return null;
  if (map.has(name)) return name;
  for (const suffix of FORMAT_SUFFIXES.get(format) || []) {
    if (map.has(name + suffix)) return name + suffix;
  }
  return null;
}

/**
 * The package whose container carries `file`: its first owner the tab may
 * unpack (installSets()' `unpackable`), or null.
 */
export function remoteOwner(map, unpackable, file) {
  const owners = (map && map.get(file)) || [];
  return owners.find((pkg) => unpackable.has(pkg)) || null;
}
