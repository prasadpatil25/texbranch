// The lookup behind the tab engine's mid-run requests (src/tex/remote.js).
//
// The engine asks `<format>/<name>` and the service worker answers from the
// mirror's containers. Two things went wrong in the spike and are pinned here:
// metrics are asked for without their suffix (`3/Lato-Regular-T1-TLF`), and
// a package the image installed is the tab's to unpack, not the machine's.

import { parseRemotePath, remoteFile, remoteOwner, registerRemote, remoteAnswers, FORMAT_SUFFIXES, REMOTE_PREFIX, REMOTE_HEADER, REMOTE_PING } from "./tex/remote.js";
import { installSets } from "./tex/packages.js";

let passed = 0;
let failed = 0;
const failures = [];
function check(name, ok, detail = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; failures.push(name); console.log(`  FAIL  ${name}${detail ? `   [${detail}]` : ""}`); }
}
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want),
  `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

console.log("requests");
eq("a format and a file", parseRemotePath("26/algorithm.sty"), { format: 26, name: "algorithm.sty" });
eq("an escaped name is decoded", parseRemotePath("26/my%20file.tex"), { format: 26, name: "my file.tex" });
eq("a folder is not a name", parseRemotePath("26/a/b.sty"), null);
eq("nor is an escaped one", parseRemotePath("26/a%2Fb.sty"), null);
eq("a format must be a number", parseRemotePath("tex/a.sty"), null);
eq("bad escapes are refused", parseRemotePath("26/%E0%A4%A"), null);
eq("nothing is nothing", parseRemotePath("26/"), null);
check("the prefix is a folder", REMOTE_PREFIX.endsWith("/") && !REMOTE_PREFIX.startsWith("/"));

console.log("files");
const map = new Map([
  ["algorithm.sty", ["algorithms"]],
  ["Lato-Regular-T1-TLF.tfm", ["lato"]],
  ["Lato-Regular-T1-TLF.vf", ["lato"]],
  ["Lato-Regular.pfb", ["lato"]],
  ["shared.sty", ["apk-only", "algorithms"]],
  ["luaotfload-x.lua", ["luaotfload"]]
]);
eq("a name as asked", remoteFile(map, 26, "algorithm.sty"), "algorithm.sty");
eq("metrics without their suffix", remoteFile(map, 3, "Lato-Regular-T1-TLF"), "Lato-Regular-T1-TLF.tfm");
eq("a virtual font asked with its own", remoteFile(map, 33, "Lato-Regular-T1-TLF.vf"), "Lato-Regular-T1-TLF.vf");
eq("a Lua module", remoteFile(map, 51, "luaotfload-x"), "luaotfload-x.lua");
eq("a format's suffix is not tried for another format", remoteFile(map, 26, "Lato-Regular-T1-TLF"), null);
eq("an unknown file", remoteFile(map, 26, "nosuch.sty"), null);
eq("no map", remoteFile(null, 26, "algorithm.sty"), null);
check("every suffix starts with a dot", [...FORMAT_SUFFIXES.values()].flat().every((s) => s.startsWith(".")));

console.log("owners");
const repo = new Map([
  ["algorithms", { file: "algorithms.tar.xz", tl: true, image: true }],
  ["lato", { file: "lato.tar.xz", tl: true }],
  ["apk-only", { file: "apk-only.apk" }]
]);
const { unpackable } = installSets(repo);
eq("a package the image installed is unpacked in the tab", remoteOwner(map, unpackable, "algorithm.sty"), "algorithms");
eq("a mirror package too", remoteOwner(map, unpackable, "Lato-Regular.pfb"), "lato");
eq("an APK is no container: the next owner is", remoteOwner(map, unpackable, "shared.sty"), "algorithms");
eq("a file no container carries", remoteOwner(map, unpackable, "nosuch.sty"), null);

console.log("registration and the worker's question");
{
  const asked = [];
  const serviceWorker = {
    register: async (url, options) => { asked.push([String(url), options]); return { scope: "https://site.example/app-root/src/tex/" }; }
  };
  eq("the endpoint is the prefix under the registration's scope",
     await registerRemote({ serviceWorker, url: new URL("https://site.example/app-root/src/tex/remote-sw.js") }),
     "https://site.example/app-root/src/tex/texlive-remote/");
  eq("registered as a module, beside this folder", asked, [["https://site.example/app-root/src/tex/remote-sw.js", { type: "module" }]]);
  eq("no service workers, no endpoint", await registerRemote({ serviceWorker: undefined }), null);
  eq("a refused registration, none either",
     await registerRemote({ serviceWorker: { register: async () => { throw new TypeError("module service workers are not supported"); } } }), null);

  const endpoint = "https://site.example/src/tex/texlive-remote/";
  const answer = (headers) => async (url) => ({ headers: new Map(Object.entries(headers(url))) });
  const pinged = [];
  check("a worker the service worker controls hears its header",
    await remoteAnswers(endpoint, answer((url) => { pinged.push(url); return { [REMOTE_HEADER]: "1" }; })));
  eq("by asking the endpoint's ping", pinged, [`${endpoint}${REMOTE_PING}`]);
  check("an uncontrolled one gets the server's 404, without the header",
    !(await remoteAnswers(endpoint, answer(() => ({})))));
  check("and no answer at all is no", !(await remoteAnswers(endpoint, async () => { throw new TypeError("Failed to fetch"); })));
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log("failures: " + failures.join(", "));
  process.exit(1);
}
