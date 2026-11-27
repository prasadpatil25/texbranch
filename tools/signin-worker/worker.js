// The sign-in relay as a Cloudflare Worker (relay.js says what it does and
// what it refuses). Deployed from this folder with `wrangler deploy`;
// wrangler.toml names CLIENT_ID (the GitHub OAuth App's, public) and
// ALLOWED_ORIGINS (the site's origin). It holds no secret: the device flow
// has none.

import { relay } from "./relay.js";

export default {
  fetch: (request, env) => relay(request, env)
};
