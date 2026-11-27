// Where the page signs in to GitHub from: a relay for GitHub's device flow,
// named for the page's hostname by signin.json at the site's root.
//
// GitHub's device-flow endpoints answer no CORS, so a page needs something
// to relay them: the bridge on loopback when one runs (tools/bridge.mjs),
// and on the static site a Cloudflare Worker (tools/signin-worker/). The
// file names the relay and the OAuth App's client id per hostname, as
// assets.json names the asset host (src/tex/assets.js), and for the same
// reason it is a committed file and never a URL parameter: a link carrying
// a relay would be a way to have someone's token handed to that relay.
//
// The scope asked for is `repo workflow`: the projects are branches of a
// repository (repo), and the GitHub engine writes its workflow file into it
// once, which GitHub allows a token only with `workflow`
// (src/tex/actions.js install()).

export const SCOPE = "repo workflow";

/**
 * The sign-in for a hostname, or null.
 * @returns {{clientId: string, relay: string, scope: string} | null}
 */
export function signinFor(config, hostname) {
  const entry = config && config.github && typeof config.github === "object" ? config.github[hostname] : null;
  if (!entry || typeof entry !== "object") return null;
  const clientId = String(entry.clientId || "");
  if (!/^[A-Za-z0-9._-]{8,64}$/.test(clientId)) return null;
  let relay;
  try { relay = new URL(String(entry.relay || "")); } catch { return null; }
  // HTTPS, or plain HTTP on loopback only (a relay a test serves beside the page).
  const loopback = relay.hostname === "localhost" || relay.hostname === "127.0.0.1";
  if (!(relay.protocol === "https:" || (relay.protocol === "http:" && loopback)) || relay.search || relay.hash) return null;
  return { clientId, relay: relay.href.replace(/\/$/, ""), scope: SCOPE };
}

/** The page's sign-in, from signin.json at the site's root; null when it names none. */
export async function loadSignin(hostname = typeof location !== "undefined" ? location.hostname : "") {
  if (!hostname) return null;
  try {
    const response = await fetch(new URL("../../signin.json", import.meta.url), { cache: "no-cache" });
    if (!response.ok) return null;
    return signinFor(await response.json(), hostname);
  } catch {
    return null;
  }
}
