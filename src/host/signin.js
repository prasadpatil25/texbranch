// Where the page signs in to GitHub from: a relay for GitHub's sign-in,
// named for the page's hostname by signin.json at the site's root, and
// whether it does the web flow (`web`: GitHub's own sign-in page and back,
// the relay holding the client secret) or the device flow (a code to type).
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

/** GitHub's sign-in page. */
export const AUTHORIZE = "https://github.com/login/oauth/authorize";

/**
 * A GitHub App the entry names (`app: {clientId, slug}`): signing in through
 * it reaches only the repositories it is installed on, and its user tokens
 * expire after 8 hours and are renewed through the relay. `install` is
 * where a user picks those repositories. Null when the entry names none.
 */
function appOf(entry) {
  const app = entry.app;
  if (!app || typeof app !== "object") return null;
  const clientId = String(app.clientId || "");
  const slug = String(app.slug || "");
  if (!/^[A-Za-z0-9._-]{8,64}$/.test(clientId) || !/^[a-z0-9][a-z0-9-]{0,99}$/.test(slug)) return null;
  return { clientId, slug, install: `https://github.com/apps/${slug}/installations/new` };
}

/**
 * The sign-in for a hostname, or null. `authorize` is GitHub's page unless
 * the entry names a loopback one (a test's fake GitHub); any other is refused.
 * @returns {{clientId: string, relay: string, scope: string, web: boolean, authorize: string, app: object | null} | null}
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
  let authorize = AUTHORIZE;
  if (entry.authorize) {
    let page;
    try { page = new URL(String(entry.authorize)); } catch { return null; }
    const local = page.protocol === "http:" && (page.hostname === "localhost" || page.hostname === "127.0.0.1");
    if (!(page.href === AUTHORIZE || local) || !page.pathname.endsWith("/login/oauth/authorize") || page.search || page.hash) return null;
    authorize = page.href;
  }
  return { clientId, relay: relay.href.replace(/\/$/, ""), scope: SCOPE, web: entry.web === true, authorize, app: appOf(entry) };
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
