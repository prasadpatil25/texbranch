// The service worker that answers the tab engine's requests for files while
// it runs (src/tex/remote.js says what and why).
//
// It lives here, beside busytex-worker.js, and claims this folder only: the
// root is net-sw.js's, and a static host sends no Service-Worker-Allowed
// header to widen a scope. A dedicated worker is controlled by the
// registration its own URL falls under, so the compile worker is ours while
// the pages are not; measured in Chrome (a spike), the engine's blocking
// request reached the worker from a page it did not control.
//
// What it answers: a file of a TeX Live package the tab may unpack, from the
// mirror's container, unpacked here with our xz decoder and kept in
// `rrd-containers` under the mirror index's digest, as the page keeps them
// (pageTree()), so either one's copy serves the other. Anything else is a 404,
// which the engine remembers for the session. A failure is a 404 too: the
// compile then reports the file missing, and the page's own loop asks again.
//
// It loads no module with a top-level await (asset-paths.js, not assets.js):
// a service worker may not.

import { parseOwnerMap, installSets } from "./packages.js";
import { containerFilesInPage } from "./archive.js";
import { ContainerCache, idbContainerStore, indexDigest } from "./container-cache.js";
import { loadAssetBase, resolveAsset, mirrorFetch } from "./asset-paths.js";
import { PROFILE } from "./profile.js";
import { REMOTE_PREFIX, REMOTE_CHANNEL, REMOTE_HEADER, REMOTE_PING, parseRemotePath, remoteFile, remoteOwner } from "./remote.js";

const scope = new URL("./", self.location.href).href;
const prefix = new URL(REMOTE_PREFIX, scope).pathname;
let index = null;
const containers = new Map();
let cache;

function store() {
  if (cache === undefined) {
    try { cache = self.indexedDB ? new ContainerCache(idbContainerStore()) : null; } catch { cache = null; }
  }
  return cache;
}

/** The mirror's index, read once a service worker's life. */
function loadIndex() {
  index ??= (async () => {
    const base = await loadAssetBase(self.location);
    const at = (name) => resolveAsset(PROFILE.tlnetIndexUrl + name, base);
    const [ownerText, repoText] = await Promise.all(["owner.map", "repo.json"].map(async (name) => {
      const response = await mirrorFetch(at(name));
      if (!response.ok) throw new Error(`${name}: ${response.status}`);
      return response.text();
    }));
    const repo = new Map(Object.entries(JSON.parse(repoText)));
    return {
      base, repo,
      map: parseOwnerMap(ownerText),
      unpackable: installSets(repo).unpackable,
      id: await indexDigest(repoText)
    };
  })();
  index.catch(() => { index = null; });
  return index;
}

/** A package's files: this worker's, this browser's copy, or the container unpacked. */
function containerFiles(idx, pkg) {
  const entry = idx.repo.get(pkg);
  if (!containers.has(pkg)) {
    const pending = (async () => {
      const kept = store() ? await store().get(idx.id, entry.file).catch(() => null) : null;
      if (kept) return { files: kept, how: "copy" };
      const response = await mirrorFetch(resolveAsset(PROFILE.tlnetPackagesUrl + entry.file, idx.base));
      if (!response.ok) throw new Error(`${entry.file}: ${response.status}`);
      const files = containerFilesInPage(new Uint8Array(await response.arrayBuffer()));
      if (store()) store().put(idx.id, entry.file, files).catch(() => {});
      return { files, how: "unpacked" };
    })();
    pending.catch(() => containers.delete(pkg));
    containers.set(pkg, pending);
  }
  return containers.get(pkg);
}

let channel = null;
function tell(message) {
  try { (channel ??= new BroadcastChannel(REMOTE_CHANNEL)).postMessage(message); } catch { /* no one to tell */ }
}

async function answer(format, name) {
  const missing = () => new Response(null, { status: 404 });
  try {
    const idx = await loadIndex();
    const file = remoteFile(idx.map, format, name);
    const pkg = file && remoteOwner(idx.map, idx.unpackable, file);
    if (!pkg) return missing();
    const started = performance.now();
    const { files, how } = await containerFiles(idx, pkg);
    const data = files.get(file);
    if (!data) return missing();
    tell({ file, pkg, how, ms: Math.round(performance.now() - started) });
    return new Response(data, { headers: { "content-type": "application/octet-stream" } });
  } catch (err) {
    tell({ file: name, error: String(err && err.message || err) });
    return missing();
  }
}

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(prefix) || event.request.method !== "GET") return;
  const rest = url.pathname.slice(prefix.length);
  // The compile worker asks once whether it is ours (remoteAnswers()).
  if (rest === REMOTE_PING) {
    event.respondWith(new Response(null, { status: 204, headers: { [REMOTE_HEADER]: "1" } }));
    return;
  }
  const request = parseRemotePath(rest);
  event.respondWith(request ? answer(request.format, request.name) : new Response(null, { status: 404 }));
});
