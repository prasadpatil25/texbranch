// The TeX machine's way out, over the browser's own fetch().
//
// A page cannot open a socket, so a machine in a tab has no internet of its
// own. v86 ships a network adapter that ends the guest's TCP in the page:
// it answers the guest's ARP and DNS itself, accepts connections on port 80,
// reads each HTTP request, and makes it a fetch() from the tab (its "fetch"
// relay). This file is the fetch it is given: what the machine may reach,
// and what it is told when it may not.
//
// What it can reach is what the browser lets a page read. A host that does
// not allow cross-origin reads (CORS) answers the browser and not the page,
// so most of the web -- package mirrors, CTAN, github.com's git endpoints --
// fails here however reachable it is from a terminal, and the guest is told
// so. A browser extension that fetches for the page is the way past that.
//
// The guest speaks plain HTTP only: its own TLS would need a socket. So an
// http:// address is fetched as https://, and the browser makes the secure
// connection; a page served over https may not fetch http:// anyway.
//
// Three refusals, each said to the guest as an HTTP answer it can print:
//   - the switch is off (per project, off by default): nothing leaves the tab;
//   - this computer (localhost, 127.0.0.0/8, ::1): a shared project's script
//     must not reach the services of whoever opened it. Allowed only when the
//     page is itself served from this computer, which is development and the
//     smoke test (v86 maps http://<port>.external to localhost:<port>);
//   - a private or link-local address (a router, a printer, the cloud's
//     metadata address), and the same after a redirect. A public name that
//     resolves to one is the browser's to stop (Chrome's local network
//     access); the page never sees the address a name resolves to.

/** The guest's side of the link, as guest/init sets it up: no DHCP needed. */
export const LINK = { router: "10.0.2.2", guest: "10.0.2.15" };

/** The resolver line the machine's chroot needs; v86 answers DNS at the router. */
export const RESOLVER = `nameserver ${LINK.router}`;

const OFF = "This machine's internet is off. Turn it on with Internet beside the terminal: " +
  "the tab then fetches http:// addresses for the machine.";

function ipv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n <= 255) ? parts : null;
}

/**
 * The sixteen bytes of an IPv6 address, or null. Every form an address can be
 * written in is read here, because a URL rewrites one into another: a link in
 * `[::ffff:127.0.0.1]` form reaches bridgeTarget() as `[::ffff:7f00:1]`, and
 * the old dotted-text test let that through to the private address it names.
 * A `%zone` is the interface, not the address, and is dropped.
 *
 * @param {string} host
 * @returns {Uint8Array|null}
 */
export function ipv6Bytes(host) {
  let h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  const zone = h.indexOf("%");
  if (zone >= 0) h = h.slice(0, zone);
  if (!h.includes(":")) return null;
  const halves = h.split("::");
  if (halves.length > 2) return null;
  const groups = (part) => {
    if (part === "") return [];
    const out = [];
    for (const token of part.split(":")) {
      if (token.includes(".")) {
        const v4 = ipv4(token);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        out.push(parseInt(token, 16));
      }
    }
    return out;
  };
  const head = groups(halves[0]);
  const tail = halves.length === 2 ? groups(halves[1]) : [];
  if (!head || !tail) return null;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const all = [...head, ...new Array(halves.length === 2 ? missing : 0).fill(0), ...tail];
  const bytes = new Uint8Array(16);
  all.forEach((g, i) => { bytes[i * 2] = g >> 8; bytes[i * 2 + 1] = g & 255; });
  return bytes;
}

/**
 * The IPv4 address an IPv6 address carries, or null: `::ffff:a.b.c.d` (the
 * mapped form a dual-stack socket writes) and `::a.b.c.d` (the compatible
 * form, deprecated but still a way to name the same host).
 */
function carriedIPv4(bytes) {
  const zero = (from, to) => bytes.subarray(from, to).every((b) => b === 0);
  if (zero(0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return [bytes[12], bytes[13], bytes[14], bytes[15]];
  }
  if (zero(0, 12) && bytes.subarray(12).some((b) => b !== 0)) {
    return [bytes[12], bytes[13], bytes[14], bytes[15]];
  }
  return null;
}

/** This computer, by name or address. */
export function isLoopback(host) {
  const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  const v4 = ipv4(h);
  if (v4) return v4[0] === 127 || v4.every((n) => n === 0);
  const v6 = ipv6Bytes(h);
  if (!v6) return false;
  if (v6.every((b, i) => (i === 15 ? b <= 1 : b === 0))) return true; // :: and ::1
  const mapped = carriedIPv4(v6);
  return !!mapped && (mapped[0] === 127 || mapped.every((n) => n === 0));
}

/** A private, link-local or shared address, or a name only a local network has. */
export function isPrivate(host) {
  const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (/\.(local|internal|lan|home\.arpa)$/.test(h) || !h.includes(".") && !h.includes(":")) return true;
  const v4 = ipv4(h);
  if (v4) {
    const [a, b] = v4;
    return a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  const v6 = ipv6Bytes(h);
  if (v6) {
    // Unique local (fc00::/7), link-local (fe80::/10), multicast (ff00::/8:
    // no host to fetch), and an address that carries an IPv4 one.
    if ((v6[0] & 0xfe) === 0xfc) return true;
    if (v6[0] === 0xfe && (v6[1] & 0xc0) === 0x80) return true;
    if (v6[0] === 0xff) return true;
    const carried = carriedIPv4(v6);
    if (carried) return isPrivate(carried.join(".")) || isLoopback(carried.join("."));
  }
  return false;
}

/**
 * Where a request of the guest's goes: `{ url }`, upgraded to https:// for
 * anything but this computer, or `{ refused }` with why.
 *
 * @param {string} href the address v86 built from the request
 * @param {Object} [options]
 * @param {string} [options.pageHost] the page's own hostname
 */
export function bridgeTarget(href, { pageHost = "" } = {}) {
  let url;
  try { url = new URL(href); } catch { return { refused: `"${href}" is not an address the machine can ask for` }; }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { refused: `${url.protocol.replace(/:$/, "")} addresses do not pass through the tab; http and https do` };
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (isLoopback(host)) {
    if (!isLoopback(pageHost)) return { refused: `${host} is the computer this page runs on: the machine may reach the internet, not it` };
    // The page's own name for this computer, so the read is same-origin:
    // v86 says localhost, and a page on 127.0.0.1 is another origin.
    url.hostname = pageHost;
    return { url: url.href };
  }
  if (isPrivate(host)) return { refused: `${host} is on a private network: the machine may reach the internet, not it` };
  if (url.protocol === "http:") url.protocol = "https:";
  return { url: url.href };
}

/** An answer the guest's client prints: the refusal in plain words. */
function refusal(status, statusText, text) {
  return new Response(`${text}\n`, { status, statusText, headers: { "content-type": "text/plain; charset=utf-8" } });
}

/**
 * The fetch v86's adapter calls for each request of the guest's
 * (`emulator.network_adapter.fetch`). Never rejects: a refusal or a failure
 * is an HTTP answer, so the guest's wget or curl says why instead of hanging.
 *
 * @param {Object} options
 * @param {() => boolean} options.enabled the project's switch, asked per request
 * @param {string} [options.pageHost]
 * @param {typeof fetch} [options.fetch]
 * @param {(event: Object) => void} [options.onEvent]
 */
export function bridgeFetch({ enabled, pageHost = "", fetch: doFetch = (...args) => globalThis.fetch(...args), onEvent = () => {} }) {
  return async (href, init = {}) => {
    if (!enabled()) {
      onEvent({ type: "off", href: String(href) });
      return refusal(503, "Internet Off", OFF);
    }
    const target = bridgeTarget(String(href), { pageHost });
    if (target.refused) {
      onEvent({ type: "refused", href: String(href), reason: target.refused });
      return refusal(403, "Forbidden", `Refused: ${target.refused}.`);
    }
    const host = new URL(target.url).host;
    let response;
    try {
      response = await doFetch(target.url, { ...init, redirect: "follow" });
    } catch (err) {
      // Nearly always CORS, and nearly always confusing unless said.
      onEvent({ type: "unreachable", url: target.url, error: err.message });
      return refusal(502, "Bad Gateway", `${host} could not be read from this browser (${err.message}). ` +
        "The tab fetches for the machine, so the browser's rules apply: a site that does not allow " +
        "cross-origin reads (CORS) cannot be reached this way.");
    }
    // The fetch followed any redirect; where it landed is checked as where it was asked.
    const landed = response.url ? bridgeTarget(response.url, { pageHost }) : { url: target.url };
    if (landed.refused) {
      onEvent({ type: "refused", href: response.url, reason: landed.refused });
      return refusal(403, "Forbidden", `Refused after a redirect: ${landed.refused}.`);
    }
    onEvent({ type: "fetched", url: target.url, status: response.status });
    return response;
  };
}
