// The tunnel relay as a Cloudflare Worker (relay.js says what it does and
// what it refuses). Deployed from this folder with `wrangler deploy`;
// wrangler.toml names ALLOWED_ORIGINS, the origins that may open it -- the
// static site's, no path -- and the two rate limits, PER_IP and PER_USER. The
// Worker's wss:// address then goes in tunnel.json at the site's root, under
// that site's hostname.
//
// connect() is imported here, not in relay.js, so the suite can load relay.js
// in Node, where cloudflare:sockets does not exist.

import { connect } from "cloudflare:sockets";
import { tunnel } from "./relay.js";

export default {
  fetch: (request, env) => tunnel(request, env, { connect })
};
