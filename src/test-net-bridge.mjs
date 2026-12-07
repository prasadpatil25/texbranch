// Tests for the TeX machine's way out (src/net/bridge.js).
//
// The bridge is v86's "fetch" network adapter with our fetch in it: each
// HTTP request of the guest's becomes a fetch() from the tab. What it lets
// out is the whole of the security story -- a project's script runs in the
// machine, and the machine runs in whoever opened the project's browser --
// so each refusal is checked here, with a fake fetch that records what left.
//
// Run with: node src/test-net-bridge.mjs

import { bridgeTarget, bridgeFetch, isLoopback, isPrivate, LINK, RESOLVER } from "./net/bridge.js";

let passed = 0, failed = 0;
const failures = [];
function check(name, ok, detail = "") {
  if (ok) { passed++; console.log("  PASS  " + name); }
  else { failed++; failures.push(name); console.log("  FAIL  " + name + (detail ? "   [" + detail + "]" : "")); }
}
function eq(name, actual, expected) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected),
        `got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
}

console.log("\nthis computer and private networks");
{
  check("localhost, its subdomains, 127/8, ::1 and 0.0.0.0 are this computer",
    ["localhost", "app.localhost", "127.0.0.1", "127.9.8.7", "::1", "[::1]", "0.0.0.0"].every(isLoopback));
  check("a public name or address is not", !["example.org", "8.8.8.8", "128.0.0.1"].some(isLoopback));
  check("RFC 1918, link-local, shared and zero addresses are private",
    ["10.0.2.2", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.1.2.3"].every(isPrivate));
  check("their neighbours are not", !["172.15.0.1", "172.32.0.1", "192.169.0.1", "100.128.0.1", "11.0.0.1"].some(isPrivate));
  check("local names and single labels are private", ["printer.local", "nas.lan", "db.internal", "router.home.arpa", "printer"].every(isPrivate));
  check("IPv6 unique-local, link-local and mapped private addresses are private",
    ["fd00::1", "fc12::5", "fe80::1", "::ffff:192.168.0.1", "::ffff:127.0.0.1"].every(isPrivate));
  check("a public IPv6 address is not", !isPrivate("2606:4700::1111"));
}

console.log("\nwhere a request goes");
{
  eq("http:// is fetched as https://: the browser makes the secure connection",
    bridgeTarget("http://raw.githubusercontent.com/a/b/main/x.tex"), { url: "https://raw.githubusercontent.com/a/b/main/x.tex" });
  eq("https:// stays", bridgeTarget("https://api.github.com/repos/a/b"), { url: "https://api.github.com/repos/a/b" });
  check("this computer is refused from a deployed page",
    /computer this page runs on/.test(bridgeTarget("http://localhost:8017/x", { pageHost: "user.github.io" }).refused));
  eq("and allowed, as http and by the page's own name for it, from a page on this computer (development, the smoke test)",
    bridgeTarget("http://localhost:8017/x", { pageHost: "127.0.0.1" }), { url: "http://127.0.0.1:8017/x" });
  check("a private address is refused even from a local page",
    /private network/.test(bridgeTarget("http://192.168.1.1/admin", { pageHost: "localhost" }).refused));
  check("the cloud's metadata address is refused", /private network/.test(bridgeTarget("http://169.254.169.254/latest").refused));
  check("other schemes are refused", /do not pass through/.test(bridgeTarget("ftp://example.org/x").refused));
  check("a malformed address is refused", /not an address/.test(bridgeTarget("http://").refused));
}

console.log("\nthe fetch v86 is given");
{
  const left = [];
  const fake = (answers) => async (url, init) => {
    left.push({ url, redirect: init.redirect });
    const answer = answers[url];
    if (answer instanceof Error) throw answer;
    const response = new Response(answer?.body ?? "ok", { status: answer?.status ?? 200 });
    Object.defineProperty(response, "url", { value: answer?.landed ?? url });
    return response;
  };
  let on = false;
  const events = [];
  const run = bridgeFetch({ enabled: () => on, pageHost: "user.github.io", onEvent: (e) => events.push(e.type),
    fetch: fake({
      "https://api.github.com/zen": { body: "Keep it logically awesome." },
      "https://example.org/": new TypeError("Failed to fetch"),
      "https://short.example/x": { landed: "http://192.168.0.1/x" }
    }) });

  const off = await run("http://api.github.com/zen", {});
  check("off: refused in the tab, nothing leaves", off.status === 503 && /internet is off/.test(await off.text()) && left.length === 0);
  on = true;
  const zen = await run("http://api.github.com/zen", { method: "GET" });
  check("on: fetched as https, the answer handed back", zen.status === 200 && (await zen.text()) === "Keep it logically awesome." &&
    left[0].url === "https://api.github.com/zen" && left[0].redirect === "follow", JSON.stringify(left));
  const home = await run("http://localhost:631/admin", {});
  check("this computer, refused without asking it", home.status === 403 && /Refused: localhost/.test(await home.text()) && left.length === 1);
  const cors = await run("http://example.org/", {});
  check("a site the browser will not read for the page: 502, saying why (CORS)",
    cors.status === 502 && /cross-origin reads \(CORS\)/.test(await cors.text()));
  const moved = await run("http://short.example/x", {});
  check("a redirect to a private address is refused after it", moved.status === 403 && /after a redirect: 192\.168\.0\.1/.test(await moved.text()));
  eq("and each outcome is told", events, ["off", "fetched", "refused", "unreachable", "refused"]);
}

console.log("\nthe link");
{
  eq("the guest's addresses are guest/init's, so the guest needs no DHCP", LINK, { router: "10.0.2.2", guest: "10.0.2.15" });
  eq("the resolver is the router, where v86 answers DNS", RESOLVER, "nameserver 10.0.2.2");
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
