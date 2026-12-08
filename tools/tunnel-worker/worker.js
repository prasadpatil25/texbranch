// The tunnel relay as a Cloudflare Worker (relay.js says what it does and
// what it refuses). Deployed from this folder with `wrangler deploy`;
// wrangler.toml names ALLOWED_ORIGINS, the origins that may open it -- the
// static site's, no path. The Worker's wss:// address then goes in
// tunnel.json at the site's root, under that site's hostname.

import { tunnel } from "./relay.js";

export default {
  fetch: (request, env) => tunnel(request, env)
};
