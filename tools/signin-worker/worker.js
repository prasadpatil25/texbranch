// The sign-in relay as a Cloudflare Worker (relay.js says what it does and
// what it refuses). Deployed from this folder with `wrangler deploy`;
// wrangler.toml names CLIENT_ID (the GitHub OAuth App's, public) and
// ALLOWED_ORIGINS (the site's origin). The web flow's exchange needs the
// OAuth App's client secret, held as a Worker secret (CLIENT_SECRET, set with
// `wrangler secret put CLIENT_SECRET`), never in a file; without it only
// the device flow is relayed. The GitHub App's (APP_CLIENT_ID in
// wrangler.toml) is APP_CLIENT_SECRET, which also renews its expiring tokens.

import { relay } from "./relay.js";

export default {
  fetch: (request, env) => relay(request, env)
};
