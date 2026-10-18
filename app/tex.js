// An editor whose machine is a git branch.
//
// Everything hard lives in /src: the sync engine, the bounded guest runner,
// the 9p file helpers, the log and synctex parsers. This file is assembly --
// wiring them to a browser page, the way app.js does for the machine app --
// plus the three things a LaTeX page needs on top: an editor, a compile
// button that respects the spike's gate (explicit compile, 28.6s warm), and a
// PDF that knows where its text came from.
//
// A file never travels over the serial console. The console's tail window is
// 400 characters and a log is kilobytes, so everything larger than a line
// goes through the emulator's 9p share: the browser writes with create_file,
// the guest copies to or from /mnt with a short command, and the browser
// reads back with read_file. See src/tex/files.js.

import { createHost } from "../src/host/index.js";
import { Machine, ConflictError } from "../src/core/machine.js";
import { Lease, holderName } from "../src/core/lease.js";
import { V86Device, serialFlush } from "../src/device/v86.js";
import { Governor } from "../src/core/governor.js";
import { Terminal } from "../src/ui/terminal.js";
import * as fsModule from "../src/guest/fs.js";
import * as alpineModule from "../src/guest/alpine.js";
import { makeRunner, serialize, MAX_LINE_BYTES } from "../src/guest/runner.js";
import { bootOptions } from "./guest-image.js";
import { publish } from "../src/core/publish.js";
import { PROFILE, ROOTFS_URL, ROOTFS_NAME, IMAGE, baseGeometry, COMPILERS, DEFAULT_COMPILER, checkJob } from "../src/tex/profile.js";
import * as texFiles from "../src/tex/files.js";
import * as projectModule from "../src/tex/project.js";
import { compile } from "../src/tex/compile.js";
import { parseOwnerMap, mergeInstallIndex, packagesToFetch } from "../src/tex/packages.js";
import * as manifestModule from "../src/core/manifest.js";
import { toPdfPoint, fromPdfPoint, toPoints, SP_PER_POINT, tagForFile } from "../src/tex/synctex.js";

import { Compartment } from "@codemirror/state";
import {
  EditorView, keymap, lineNumbers, highlightActiveLine, drawSelection, placeholder
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { lintGutter, setDiagnostics } from "@codemirror/lint";
import { StreamLanguage, syntaxHighlighting, HighlightStyle } from "@codemirror/language";
import { stex } from "@codemirror/legacy-modes/mode/stex";
import { tags } from "@lezer/highlight";

import * as pdfjs from "../vendor/pdfjs/build/pdf.mjs";

pdfjs.GlobalWorkerOptions.workerSrc =
  new URL("../vendor/pdfjs/build/pdf.worker.mjs", import.meta.url).href;

/** After this long of quiet, the buffer is written to the disk. */
const SAVE_DEBOUNCE_MS = 2000;
/** And after this long of further quiet, the disk is committed to the branch. */
const SYNC_DEBOUNCE_MS = 15000;

/** TeX points per PDF big point. The two units differ by a factor of 72.27/72. */
const TEX_PT_PER_BP = 72.27 / 72;

const $ = (id) => document.getElementById(id);

/** Editor text and fetch bodies turn into file bytes as UTF-8, newlines intact. */
const toBytes = (text) => new TextEncoder().encode(text);
const state = {
  host: null, device: null, machine: null, emulator: null, terminal: null,
  governor: null, lease: null, renewing: null, bootFailed: false,
  booted: false, chrootReady: false, provisioned: false,
  files: [], currentFile: null, dirty: false, compiling: false,
  saveTimer: null, syncTimer: null, syncQueue: Promise.resolve(),
  lastResult: null, synctexDoc: null,
  pdfDoc: null, pdfPage: null, pdfScale: 1.6, pageNumber: 1,
  imagePackages: undefined, engines: null, fontconfigReady: false,
  project: null, syncable: false
};

// --- small comforts -----------------------------------------------------------

function log(message, kind = "") {
  const el = $("log");
  const line = document.createElement("div");
  if (kind) line.className = kind;
  line.textContent = message;
  el.appendChild(line);
  el.scrollTop = el.scrollHeight;
}

function status(text, kind = "idle") {
  const el = $("status");
  el.className = `status ${kind}`;
  el.textContent = text;
}

function enable(ids, on) { for (const id of ids) $(id).disabled = !on; }

// --- connection ----------------------------------------------------------------

try {
  const saved = localStorage.getItem("machine.repo");
  if (saved) $("repo").value = saved;
  const savedHost = localStorage.getItem("machine.hostKind");
  if (savedHost) $("hostKind").value = savedHost;
  const savedBranch = localStorage.getItem("tex.branch");
  if (savedBranch) $("branch").value = savedBranch;
  const savedCompiler = localStorage.getItem("tex.compiler");
  if (savedCompiler && COMPILERS[savedCompiler]) $("compiler").value = savedCompiler;
} catch { /* storage may be unavailable */ }

// The compiler is a setting, persisted the way the branch is, and read fresh
// at every compile -- the way Overleaf stores one per project and falls back
// to the default for anything outside its safe list.
$("compiler").addEventListener("change", () => {
  const value = $("compiler").value;
  try { localStorage.setItem("tex.compiler", value); } catch { /* ignore */ }
  const label = $("compiler").selectedOptions[0].textContent;
  log(`compiler set to ${label}; the next compile uses it`);
  status(`Compiler: ${label}.`, "idle");
});

async function connectRepository() {
  const token = $("token").value.trim();
  const [owner, repo] = $("repo").value.trim().split("/");
  const kind = $("hostKind").value;
  if (!token || !owner || !repo) {
    status("Enter a token and owner/repo.", "bad");
    return;
  }

  state.governor = new Governor({ ratePerMin: 150, concurrency: 8 });

  try {
    state.host = createHost(kind, { token, owner, repo, governor: state.governor });
    const info = await state.host.validate();
    if (!info.canWrite) throw new Error(`the token cannot write to ${owner}/${repo}`);
    status(`Connected as ${info.login}.`, "ok");
    try {
      localStorage.setItem("machine.repo", `${owner}/${repo}`);
      localStorage.setItem("machine.hostKind", kind);
    } catch { /* ignore */ }
    enable(["boot"], true);
  } catch (err) {
    status(err.message, "bad");
  }
}

$("connect").addEventListener("click", connectRepository);

// --- boot ----------------------------------------------------------------------

/**
 * Bring up a machine sized for TeX rather than for the blank-disk demos: a
 * 1.75-gigabyte disk (the spike measured about 1 GB installed; a browser
 * refuses one ArrayBuffer near 2 GiB, so the size lives in profile.js with
 * the measurement), one gigabyte of RAM (a warm pass needs it; the 128 MB
 * default will not hold the format).
 */
$("boot").addEventListener("click", async () => {
  if (!state.host) { status("Connect first.", "bad"); return; }
  enable(["boot", "connect"], false);
  const branch = $("branch").value.trim() || `tex-${Date.now().toString(36)}`;
  $("branch").value = branch;
  try { localStorage.setItem("tex.branch", branch); } catch { /* ignore */ }

  try {
    state.imagePackages = undefined;
    // The branch's readable copy of the sources: `index` is what the branch's
    // project/ tree held at the last pull or commit, `dirty` the workspace
    // paths this session has saved and not yet pushed.
    state.project = { index: new Map(), dirty: new Set() };
    state.syncable = false;

    // The branch's manifest decides the geometry when the branch exists; for
    // a branch that does not, the prebuilt image does, if one is served.
    // Either way the disk's origin is settled before the emulator is built:
    // a machine cannot change its base later without its chunks hydrating
    // onto the wrong disk.
    const peeked = await peekManifest(branch);
    const existingManifest = peeked ? peeked.manifest : null;
    let imageBytes = null;
    let imageId = null;
    if (existingManifest) {
      if (!existingManifest.baseIsBlank && (await headLength(existingManifest.base)) === null) {
        throw new Error(
          `this machine is built on ${existingManifest.base}, which is not ` +
          `reachable from here; without it the disk would boot with holes.`
        );
      }
      // The guard further down compares two digests: the identity the branch
      // recorded and the identity of what is served now. Reading only the
      // first would leave the second null on every return to an image-based
      // branch, and an unread served identity refuses -- so the same build
      // could never be booted twice.
      if (!existingManifest.baseIsBlank && existingManifest.base === IMAGE.url) {
        imageId = await servedImageId();
      }
    } else {
      imageBytes = await headLength(IMAGE.url);
      if (imageBytes === null) {
        log(`no prebuilt TeX image at ${IMAGE.url}; booting a blank disk, and ` +
            `Install TeX will be needed`, "warn");
      } else {
        imageId = await servedImageId();
      }
    }
    const geometry = baseGeometry({ existing: existingManifest, imageBytes, imageId });
    const diskSize = geometry.diskSize;
    log(`booting a ${(diskSize / 1048576).toFixed(0)} MB machine on ${branch}` +
        (geometry.baseIsBlank ? "" : " from the prebuilt TeX image"));

    // A blank base is one ArrayBuffer, and the browser has a hard opinion
    // about how large one of those may be -- say what was tried if it
    // disagrees. An image base is streamed instead: v86 fetches the ranges it
    // needs and caches the blocks it touches, so the disk never exists as one
    // allocation and the browser's buffer ceiling does not apply.
    let hda;
    if (geometry.baseIsBlank) {
      let diskBuffer;
      try {
        diskBuffer = new ArrayBuffer(diskSize);
      } catch (err) {
        throw new Error(
          `the browser refused to allocate the ${(diskSize / 1048576).toFixed(0)} MB ` +
          `disk buffer (${err.message}). Close other tabs to free memory, or ` +
          `lower diskMb in src/tex/profile.js.`
        );
      }
      hda = { buffer: diskBuffer };
    } else {
      hda = {
        url: geometry.base, size: diskSize,
        async: true, fixed_chunk_size: PROFILE.chunkSize
      };
    }

    state.emulator = new V86({
      ...bootOptions({}),
      memory_size: PROFILE.ramMb * 1024 * 1024,
      hda
    });
    wireSerial();
    // From here to the shell prompt, completed console lines are also kept as
    // the boot log, so the kernel's story survives the shell's noise.
    startBootLog();

    state.device = new V86Device({
      emulator: state.emulator,
      diskSize,
      flush: serialFlush(state.emulator, { prompt: /[#$%>]\s*$/ }),
      onEvent: (e) => log(`device ${e.type}: ${e.path}`)
    });
    await state.device.waitForDevice(30000);

    state.lease = new Lease({ host: state.host, branch, holder: holderName() });
    state.machine = new Machine({
      host: state.host, device: state.device, branch,
      cipher: null, governor: state.governor, lease: state.lease
    });
    const { existing } = await state.machine.load({
      diskSize, chunkSize: PROFILE.chunkSize,
      base: geometry.base, baseIsBlank: geometry.baseIsBlank,
      baseId: geometry.baseId,
      // The peek already read the ref, the tree and the manifest to decide the
      // geometry; attaching reads them again for nothing unless it is handed
      // what boot already has.
      attached: peeked
    });

    // A branch's chunks are bytes at offsets; they mean whatever the base at
    // those offsets means. The served image can be rebuilt under the same URL
    // -- this one was -- and restoring chunks from another generation lands
    // them on blocks this disk never wrote, which corrupts the filesystem
    // exactly where the branch thought it had content. The manifest records
    // which generation it was born from; a mismatch, or a branch too old to
    // have recorded one, refuses here, before hydration, with a way out.
    if (existing && !geometry.baseIsBlank && geometry.base === IMAGE.url) {
      const recorded = state.machine.manifest.baseId ?? null;
      if (!imageId || recorded !== imageId) {
        throw new Error(
          `${branch} was written against a different build of the TeX image ` +
          `(recorded ${recorded ? recorded.slice(0, 12) : "none"}, served ` +
          `${imageId ? imageId.slice(0, 12) : "unknown"}); its chunks would ` +
          `be restored onto blocks this disk never wrote. Boot a new branch ` +
          `name -- a name that is new builds a clean machine from the image ` +
          `as it is now -- or delete ${branch} on the host and boot it again.`
        );
      }
    }

    // The lease is one write on the branch; the restore is many reads of it.
    // Neither waits on the other, so both start now. The restore is the long
    // one, and running them in sequence added the lease's round trips to it.
    state.bootFailed = false;
    const leasing = (async () => {
      try {
        await state.lease.acquire();
        // The boot may have given up while this was in flight. A lease on a
        // machine that did not come up is not kept and not renewed; the next
        // attempt, here or elsewhere, is not met with a lock on nothing.
        if (state.bootFailed) {
          await state.lease.release().catch(() => {});
          return;
        }
        state.renewing = setInterval(() => state.lease.renew().catch(() => {}), 4 * 60 * 1000);
        state.syncable = true;
        addEventListener("pagehide", () => {
          if (state.lease) state.lease.release().catch(() => {});
        }, { once: true });
      } catch (err) {
        log(err.message + " — this tab can run the machine but cannot sync it", "warn");
      }
    })();

    const restoring = [];
    if (existing) {
      log(`restoring ${branch} onto the disk`);
      restoring.push(state.machine.hydrate({
        onProgress: ({ applied, total }) => {
          if (applied === total || applied % 25 === 0) {
            status(`Restoring ${applied} of ${total} chunks.`, "idle");
          }
        }
      }));
    }

    await Promise.all([leasing, ...restoring]);

    state.device.start();
    await waitForPrompt(180000);
    log("shell is up");
    stopBootLog();
    await captureDmesg();

    const empty = Object.keys(state.machine.manifest.chunks).length === 0;
    await fsModule.open(guestRun, { allowFormat: empty, binds: [] });
    log("disk mounted");

    state.booted = true;
    enable(["sync", "compile", "addFiles", "compiler", "switch"], true);
    $("termInput").disabled = false;
    termPlaceholder();

    // A distribution on the disk means the chroot can be prepared, which is
    // what every later step -- install, compile, sync -- needs.
    if (await alpineModule.isInstalled(guestRun)) {
      await ensureChroot();
      state.provisioned = await hasTexlive();
      if (state.provisioned) {
        log("this machine already carries TeX", "ok");
        await probeCompilers();
      } else enable(["provision"], true);
    } else {
      enable(["provision"], true);
    }

    // The branch's readable copy of the sources comes down before the first
    // listing: after a restore it is what makes the workspace exactly the
    // branch's, and for a branch whose files so far only lived in disk chunks
    // it finds nothing and changes nothing.
    if (existing) {
      try {
        const pulled = await projectModule.pull(guestRun, state.emulator, state.host, {
          branch,
          // Boot's peek read this branch's ref and tree to find the manifest.
          // Handing them over is the difference between one read of the tree
          // and two on every boot of an existing machine.
          attached: peeked
        });
        state.project.index = pulled.index;
        if (pulled.applied.length || pulled.removed.length) {
          log(`project: ${pulled.applied.length} file${pulled.applied.length === 1 ? "" : "s"} ` +
              `pulled from the branch` +
              (pulled.removed.length ? `, ${pulled.removed.length} removed` : ""), "ok");
        }
      } catch (err) {
        log("project: pull failed — " + err.message, "warn");
      }
    }

    await refreshFiles();
    // A branch that exists but whose files have only ever lived in disk chunks
    // becomes readable on its next boot: with no project/ tree there is no
    // index, the first commit sends the whole workspace, and the user does not
    // have to know a migration was owed. Only an existing branch, though: on a
    // fresh name the machine has not committed yet, and a project commit here
    // would create the branch without a manifest, which the machine's first
    // sync cannot then establish on. A new branch adopts on its first sync.
    if (existing && state.syncable && !state.project.index.size && state.files.length) {
      await commitProject({ message: "project: initial import from the machine" });
    }
    if (!state.files.length) await starterDocument();
    await openFile(state.files.includes("main.tex") ? "main.tex" : state.files[0]);
    status(existing
      ? `Running, attached to ${branch}.`
      : `Running. ${branch} is created by the first sync.`, "ok");
  } catch (err) {
    log("ERROR: " + err.message, "bad");
    status(err.message, "bad");
    enable(["boot", "connect"], true);
    // A boot that failed is not a machine, so it must not keep renewing the
    // lease as if it were. Left alone, a failed tab holds the branch for as
    // long as it stays open, and the next attempt -- here, after a reload, or
    // in another tab -- is refused by a lock on a machine nobody is running.
    state.bootFailed = true;
    if (state.renewing) { clearInterval(state.renewing); state.renewing = null; }
    if (state.lease) state.lease.release().catch(() => {});
  }
});

// --- switching machines ---------------------------------------------------------

/**
 * Close this machine and return to the boot form, so another branch can be
 * entered. The reset is a reload: the emulator, the terminal and every timer
 * die with the page, and the pagehide release of the lease is best-effort in
 * exactly the way every other close relies on -- the stable holder name is
 * what makes an interrupted release recoverable, so a switch cannot lock the
 * tab out of the branch it is leaving.
 *
 * What a reload must not do is silently discard work. Unsynced state is pushed
 * to the branch first; when that cannot happen, the switch is confirmed again
 * rather than assumed, because after the reload the disk is the branch.
 */
$("switch").addEventListener("click", async () => {
  $("switch").disabled = true;
  const stay = () => { $("switch").disabled = false; };

  if (state.compiling) {
    // Syncing behind a running compile would unmount the chroot out from under
    // pdflatex, and waiting out a compile is not what switching means. Say what
    // is at stake and let the user pick: cancel and wait, or go.
    if (!confirm("A compile is still running. Switching cancels it, and edits " +
                 "that reached the disk but not the branch are lost. " +
                 "Switch anyway?")) return stay();
  } else {
    try {
      const result = await doSync({});
      if (result === null && !confirm("Another writer moved the branch first, so " +
                                      "the latest changes could not be committed. " +
                                      "Switching now loses them. Switch anyway?")) {
        return stay();
      }
    } catch (err) {
      log("ERROR: " + err.message, "bad");
      if (!confirm(`The machine's latest changes could not be synced ` +
                   `(${err.message}). Switching now loses them. Switch anyway?`)) {
        return stay();
      }
    }
  }

  await state.lease?.release().catch(() => {});
  location.reload();
});

/**
 * Read an existing machine's manifest without attaching to it. Boot needs the
 * geometry and the base before it can build anything, and both live here.
 * Returns null for a branch that does not exist yet. A branch that exists but
 * carries no manifest is not a machine, and attaching to it would mean writing
 * machine chunks into whatever it holds, so that throws rather than join the
 * null return and let boot build an emulator for a branch it cannot use.
 *
 * The ref, the tree entries and the manifest all travel together into
 * Machine.load, so attaching does not read the same three things again.
 */
async function peekManifest(branch) {
  const ref = await state.host.resolveRef(branch);
  if (!ref) return null;
  const entries = await state.host.readTree(ref.tree);
  const entry = entries.find((e) => e.path === manifestModule.MANIFEST_PATH);
  if (!entry) {
    throw new Error(
      `branch ${branch} already exists, but its head commit ${ref.commit.slice(0, 8)} ` +
      `is not a machine: there is no ${manifestModule.MANIFEST_PATH} in it. Boot a new ` +
      `branch name -- a name that is new builds a clean machine from the image -- or ` +
      `delete ${branch} on the host and boot it again.`
    );
  }
  return { ref, entries, manifest: manifestModule.parse(await state.host.readObject(entry.id)) };
}

/**
 * The length of a served disk image, or null when nothing is served there.
 *
 * The length is the machine's disk size: an image is a whole disk, not a
 * payload, so HEAD answers "is it there" and "how big is it" in one request
 * rather than fetching 2.5 GB to find out.
 */
async function headLength(url) {
  try {
    const response = await fetch(new URL(url, location.href), { method: "HEAD" });
    if (!response.ok) return null;
    const length = Number(response.headers.get("content-length"));
    return Number.isInteger(length) && length > 0 ? length : null;
  } catch { return null; }
}

/**
 * The identity of the served image, from the record build-image.mjs writes
 * beside it. The length says a disk is there; the digest says which disk,
 * which is the part hydration needs: chunks belong to the build they were
 * written against. Null when the record cannot be read, which the caller
 * treats as "cannot verify" rather than "matches".
 */
async function servedImageId() {
  try {
    const response = await fetch(new URL(IMAGE.meta, location.href));
    if (!response.ok) return null;
    const meta = await response.json();
    return typeof meta.sha256 === "string" && meta.sha256 ? meta.sha256 : null;
  } catch { return null; }
}

// --- guest console ---------------------------------------------------------------

function wireSerial() {
  if (!state.terminal) state.terminal = new Terminal($("term"));
  // The Boot log tab is a second reader on the same byte stream: the terminal
  // resolves the escapes and hands over each completed line.
  state.terminal.onLine = (text) => { if (panel.bootCapturing) appendBootLog(text); };
  state.emulator.add_listener("serial0-output-byte", (byte) => state.terminal.writeByte(byte));
}

function waitForPrompt(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    (function poll() {
      if (state.terminal && fsModule.atPrompt(state.terminal.tail)) return resolve();
      if (Date.now() > deadline) return reject(new Error("no shell prompt appeared"));
      setTimeout(poll, 150);
    })();
  });
}

// One command at a time: a debounced save and a compile both wait on markers
// from the same console, and two runs in flight would each be satisfied by the
// other's marker.
const guestRun = serialize(makeRunner({
  send: (text) => {
    if (!state.emulator || !state.terminal) throw new Error("no guest is running");
    state.emulator.serial0_send(text);
  },
  tail: () => (state.terminal ? state.terminal.tail : ""),
  reset: () => { if (state.terminal) state.terminal.resetTail(); }
}));

/**
 * The chroot mounts (proc, sys, dev) are kernel state, not disk state. Sync
 * takes them down, and the next compile needs them back; this puts them back,
 * idempotently, and is also what a fresh session calls before its first use.
 */
async function ensureChroot() {
  await alpineModule.bootstrap(guestRun, { name: ROOTFS_NAME });
  state.chrootReady = true;
}

async function hasTexlive() {
  const { ok } = await alpineModule.inside(guestRun, "pdflatex --version");
  return ok;
}

/**
 * Which engines the machine actually carries, asked once TeX is there.
 *
 * The menu offers Overleaf's four names, and the image is built to carry all
 * four -- pdflatex and latex in the base texlive package, xelatex and
 * lualatex from the texlive-xetex and texlive-luatex packages the image's
 * set names. A machine provisioned from an older image may still carry only
 * the first two. A missing engine would otherwise be a shell's "not found"
 * at compile time; the menu says it first, by disabling the option with the
 * reason in its title. A saved choice naming an engine this machine lacks
 * falls back to the default, the way Overleaf's server falls back for a
 * compiler outside its safe list.
 */
async function probeCompilers() {
  try {
    const { output } = await alpineModule.inside(
      guestRun,
      "for e in pdflatex latex xelatex lualatex; do command -v $e >/dev/null 2>&1 && echo $e; done"
    );
    const engines = new Set(output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
    state.engines = engines;
    for (const option of $("compiler").options) {
      option.disabled = !engines.has(option.value);
      option.title = engines.has(option.value)
        ? ""
        : `${option.value} is not installed on this machine`;
    }
    const selected = $("compiler").value;
    if (COMPILERS[selected] && !engines.has(selected)) {
      $("compiler").value = DEFAULT_COMPILER;
      try { localStorage.setItem("tex.compiler", DEFAULT_COMPILER); } catch { /* ignore */ }
      log(`this machine has no ${selected} engine; the compiler is back to pdfLaTeX`, "warn");
    }
  } catch {
    // A hint for the menu, not a promise: a failed probe leaves every option
    // selectable, and a compile's own "not installed" error does the talking.
  }
}

// --- provisioning -----------------------------------------------------------------

/**
 * First boot of a new machine: Alpine on the disk, then the TeX distribution
 * from the spike's measured selection. About 45 minutes for the install, once;
 * every later session restores the result from the branch in seconds of chunk
 * writes and does none of this.
 */
$("provision").addEventListener("click", async () => {
  enable(["provision"], false);
  try {
    status("Fetching the rootfs…", "idle");
    const rootfs = await fetchArrayBuffer(ROOTFS_URL);
    await state.emulator.create_file(ROOTFS_NAME, new Uint8Array(rootfs));
    log("rootfs staged into the share");

    await alpineModule.bootstrap(guestRun, {
      name: ROOTFS_NAME,
      onStep: (s) => {
        if (s.type === "unpacking") log("unpacking Alpine onto the disk");
        if (s.type === "retrying") log("the first extraction failed; unpacking again from the start", "warn");
        if (s.type === "ready") log(`apk is up (${s.apk})`, "ok");
      }
    });

    status("Fetching the TeX packages…", "idle");
    const manifest = await (await fetch(PROFILE.manifestUrl)).json();
    const files = manifest.packages.map((p) => p.file);
    let fetched = 0;
    for (const pkg of manifest.packages) {
      const bytes = await fetchArrayBuffer(PROFILE.packagesUrl + pkg.file);
      await state.emulator.create_file(pkg.file, new Uint8Array(bytes));
      if (++fetched % 10 === 0) status(`Fetched ${fetched} of ${files.length} packages.`, "idle");
    }
    log(`${files.length} packages staged (${(manifest.compressedBytes / 1048576).toFixed(0)} MB)`);

    status("Installing TeX — the first install takes about 45 minutes.", "warn");
    await alpineModule.installPackages(guestRun, {
      names: files,
      onStep: (s) => {
        if (s.type === "installing") log(`apk is installing ${s.count} packages; this is the long part`, "warn");
        if (s.type === "installed") log(`${s.added.length} packages installed`, "ok");
      },
      // The trigger scripts that generate the formats take the better part of
      // an hour on their own and end by exiting 41; the spike established that
      // the formats are there anyway and apk itself succeeds. The engine set
      // lengthens the install, so the budget is generous.
      timeoutMs: 120 * 60 * 1000
    });

    state.provisioned = await hasTexlive();
    if (!state.provisioned) throw new Error("apk finished but pdflatex will not run");
    log("TeX is ready", "ok");
    await probeCompilers();
    status("TeX installed. Compile when you like.", "ok");
  } catch (err) {
    log("provisioning failed: " + err.message, "bad");
    // The message is a summary; what the guest actually printed is where the
    // reason is, and it is the difference between a guess and a fix.
    const detail = String(err.output || "").trim().split(/\r?\n/).filter(Boolean).slice(-8);
    for (const line of detail) log(`  ${line}`, "bad");
    status(err.message, "bad");
    enable(["provision"], true);
  }
});

async function fetchArrayBuffer(url) {
  const response = await fetch(url);
  if (!response.ok) {
    const hint =
      /spikes\/tex\/extras\//.test(url)
        ? "That archive is built, not committed as such: run node spikes/tex/make-apk.mjs " +
          "and then node spikes/tex/refresh-repo.mjs."
        : /spikes\/tex\/repo\//.test(url)
          ? "The served repository index is generated: run node spikes/tex/refresh-repo.mjs."
          : /spikes\/tex/.test(url)
            ? "The TeX packages live in spikes/tex, which is generated: run node spikes/tex/prepare.mjs."
            : "";
    throw new Error(`${url} came back as HTTP ${response.status}. ` + hint);
  }
  return response.arrayBuffer();
}

// --- the theme ---------------------------------------------------------------------

/**
 * Light or dark: the system's until the reader chooses, the reader's after.
 * With no explicit choice the :root attribute is absent and the stylesheet's
 * media query decides, so an OS that flips at night flips the page; the Theme
 * button writes one of the two explicit values and remembers it per browser --
 * it is about the tab, not the machine, so it does not travel the branch.
 * The editor hears the change twice: once through the CSS variables (its
 * colours all read from them), and once through the compartment below, which
 * swaps the base theme CodeMirror considers current -- the flag behind
 * tooltips and selection internals that variables alone cannot reach.
 */
const prefersDark = matchMedia("(prefers-color-scheme: dark)");
const theme = { choice: null };
try {
  const saved = localStorage.getItem("tex.theme");
  if (saved === "light" || saved === "dark") theme.choice = saved;
} catch { /* storage may be unavailable */ }
const themeMode = () => theme.choice ?? (prefersDark.matches ? "dark" : "light");

// --- the editor --------------------------------------------------------------------

const texLanguage = StreamLanguage.define(stex);

/**
 * Syntax colours come from the page's palette rather than a bundled scheme:
 * the same --accent that draws the frame draws the commands, --warn the
 * labels and numbers, --crit an unmatched brace. The stock fallback style is
 * built for a light background (#219 blues, #708 purples), so on the dark
 * theme it was a coat of near-invisible tokens; a palette cannot drift from
 * the theme the reader chose, in either direction.
 */
const texHighlight = HighlightStyle.define([
  { tag: tags.tagName, color: "var(--accent)" },
  { tag: [tags.atom, tags.number], color: "var(--warn)" },
  { tag: [tags.string, tags.special(tags.string)], color: "var(--warn)" },
  { tag: tags.standard(tags.variableName), color: "var(--ink-2)" },
  { tag: tags.keyword, color: "var(--warn)" },
  { tag: tags.comment, color: "var(--ink-3)" },
  { tag: tags.invalid, color: "var(--crit)" }
]);

const editorThemeSpec = {
  "&": { height: "100%", backgroundColor: "var(--surface)", color: "var(--ink)" },
  ".cm-content": { caretColor: "var(--accent)", paddingBottom: "40px" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--accent)" },
  ".cm-gutters": { backgroundColor: "var(--surface)", color: "var(--ink-3)", border: "none" },
  ".cm-activeLineGutter": { backgroundColor: "var(--surface-2)" },
  ".cm-activeLine": { backgroundColor: "var(--surface-2)" },
  // The base theme styles the focused selection with a five-class selector
  // ("&dark.cm-focused > .cm-scroller > ...", a near-black), which beats a
  // plain ".cm-selectionBackground" rule whatever the order -- that is the
  // dark block the selection used to be. Matching its shape with one class
  // more (".cm-editor" is on the same element as the theme class) is what
  // makes --accent-soft actually win, focused or not.
  ".cm-selectionLayer .cm-selectionBackground": { backgroundColor: "var(--accent-soft)" },
  "&.cm-editor.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground":
    { backgroundColor: "var(--accent-soft)" },
  ".cm-panels": { backgroundColor: "var(--surface-2)", color: "var(--ink)", border: "none" },
  ".cm-searchMatch": { backgroundColor: "var(--warn-soft)" }
};
const editorThemeDark = EditorView.theme(editorThemeSpec, { dark: true });
const editorThemeLight = EditorView.theme(editorThemeSpec, { dark: false });
const themeCompartment = new Compartment();

const view = new EditorView({
  parent: $("editor"),
  doc: "",
  extensions: [
    lineNumbers(), drawSelection(), history(), highlightActiveLine(),
    highlightSelectionMatches(), closeBrackets(),
    keymap.of([
      { key: "Mod-Enter", run: () => { runCompile(); return true; } },
      { key: "Mod-s", run: () => { saveNow(); return true; } },
      ...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab
    ]),
    texLanguage, syntaxHighlighting(texHighlight),
    lintGutter(),
    themeCompartment.of(themeMode() === "dark" ? editorThemeDark : editorThemeLight),
    placeholder("Connect, boot, and the project appears here."),
    EditorView.updateListener.of((update) => {
      if (update.docChanged) {
        state.dirty = true;
        $("savestate").textContent = "editing…";
        scheduleSave();
      }
    })
  ]
});

function applyTheme() {
  const mode = themeMode();
  if (theme.choice) document.documentElement.dataset.theme = mode;
  else delete document.documentElement.dataset.theme;
  const button = $("theme");
  button.textContent = mode === "dark" ? "light theme" : "dark theme";
  button.title = theme.choice
    ? `The ${mode} theme, chosen here. Click to switch back.`
    : `Following the system, currently ${mode}. Clicking chooses explicitly.`;
  view.dispatch({
    effects: themeCompartment.reconfigure(mode === "dark" ? editorThemeDark : editorThemeLight)
  });
}

$("theme").addEventListener("click", () => {
  theme.choice = themeMode() === "dark" ? "light" : "dark";
  try { localStorage.setItem("tex.theme", theme.choice); } catch { /* ignore */ }
  applyTheme();
});
// While no choice is stored, a system flip (dark at sunset, say) moves the
// page by itself; the editor and the button still need telling.
prefersDark.addEventListener("change", () => { if (!theme.choice) applyTheme(); });
applyTheme();

function scheduleSave() {
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(() => { saveNow().catch(report); }, SAVE_DEBOUNCE_MS);
}

async function saveNow() {
  if (!state.currentFile || !state.dirty) return;
  const bytes = toBytes(view.state.doc.toString());
  await texFiles.write(guestRun, state.emulator, { path: state.currentFile, bytes });
  if (state.project) state.project.dirty.add(state.currentFile);
  state.dirty = false;
  $("savestate").textContent = "saved";
  scheduleSync();
}

function scheduleSync() {
  clearTimeout(state.syncTimer);
  state.syncTimer = setTimeout(() => { doSync({ autosave: true }).catch(report); }, SYNC_DEBOUNCE_MS);
}

function report(err) { log("ERROR: " + err.message, "bad"); status(err.message, "bad"); }

async function refreshFiles() {
  state.files = await texFiles.list(guestRun, state.emulator);
  renderTree();
}

/**
 * The file list is a tree, the way an editor shows a project: the folders the
 * import preserved, each row a file. A flat strip of names would hide the
 * structure the \input paths depend on and wrap worse the bigger the paper
 * grows; a tree keeps every file one scrollbar away at a fixed height.
 */
const SIDEBAR_MIN_WIDTH = 150;
const SIDEBAR_MAX_WIDTH = 420;
const sidebar = { width: 210, collapsed: false, closed: new Set() };
try {
  const savedWidth = Number(localStorage.getItem("tex.sidebarWidth"));
  if (savedWidth >= SIDEBAR_MIN_WIDTH && savedWidth <= SIDEBAR_MAX_WIDTH) sidebar.width = savedWidth;
  sidebar.collapsed = localStorage.getItem("tex.sidebarCollapsed") === "1";
  const closed = JSON.parse(localStorage.getItem("tex.treeClosed") || "[]");
  if (Array.isArray(closed)) sidebar.closed = new Set(closed.filter((p) => typeof p === "string"));
} catch { /* storage may be unavailable */ }

function applySidebar() {
  $("sidebar").classList.toggle("collapsed", sidebar.collapsed);
  document.querySelector("main").style.setProperty("--sidebar-w", `${sidebar.collapsed ? 36 : sidebar.width}px`);
  $("sidebarToggle").innerHTML = sidebar.collapsed ? "&#9656;" : "&#9666;";
  try {
    localStorage.setItem("tex.sidebarWidth", String(sidebar.width));
    localStorage.setItem("tex.sidebarCollapsed", sidebar.collapsed ? "1" : "");
    localStorage.setItem("tex.treeClosed", JSON.stringify([...sidebar.closed]));
  } catch { /* ignore */ }
}

function renderTree() {
  const box = $("filetree");
  box.innerHTML = "";
  if (!state.files.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = state.booted ? "No files yet — Add files." : "The project appears here after Boot.";
    box.appendChild(empty);
    return;
  }
  const root = { dirs: new Map(), files: [] };
  for (const path of state.files) {
    const parts = path.split("/");
    let node = root;
    for (const part of parts.slice(0, -1)) {
      if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), files: [] });
      node = node.dirs.get(part);
    }
    node.files.push(parts[parts.length - 1]);
  }
  renderLevel(root, "", 0, box);
}

function renderLevel(node, prefix, depth, box) {
  for (const name of [...node.dirs.keys()].sort()) {
    const path = prefix ? `${prefix}/${name}` : name;
    const open = !sidebar.closed.has(path);
    const head = document.createElement("button");
    head.className = "tree-head";
    head.style.setProperty("--depth", depth);
    head.title = `${open ? "Collapse" : "Expand"} ${path}/`;
    const chev = document.createElement("span");
    chev.className = "chev";
    chev.textContent = open ? "\u25be" : "\u25b8";
    head.append(chev, document.createTextNode(name + "/"));
    head.addEventListener("click", () => {
      if (open) sidebar.closed.add(path); else sidebar.closed.delete(path);
      applySidebar();
      renderTree();
    });
    box.appendChild(head);
    if (open) renderLevel(node.dirs.get(name), path, depth + 1, box);
  }
  for (const name of [...node.files].sort()) {
    const path = prefix ? `${prefix}/${name}` : name;
    const file = document.createElement("button");
    file.className = "tree-file" + (path === state.currentFile ? " on" : "");
    file.dataset.path = path;
    file.style.setProperty("--depth", depth);
    file.title = path;
    file.textContent = name;
    file.addEventListener("click", () => openFile(path).catch(report));
    box.appendChild(file);
  }
}

$("sidebarToggle").addEventListener("click", () => {
  sidebar.collapsed = !sidebar.collapsed;
  applySidebar();
});

{
  const grip = $("sidebarGrip");
  grip.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    grip.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startWidth = sidebar.width;
    const move = (e) => {
      sidebar.width = Math.max(SIDEBAR_MIN_WIDTH,
        Math.min(startWidth + Math.round(e.clientX - startX), SIDEBAR_MAX_WIDTH));
      applySidebar();
    };
    const done = () => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", done);
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", done);
  });
}

// --- the editor split ---------------------------------------------------------------

/**
 * The editor's right edge drags the way the file list's does, trading width
 * between the editor and the PDF. Stored as the editor's share of what the
 * sidebar leaves, not as pixels: the panes then keep their arrangement when
 * the window resizes, which a fixed width cannot promise. Kept per browser,
 * like the other widths.
 */
const EDITOR_SPLIT_MIN = 0.2;
const EDITOR_SPLIT_MAX = 0.8;
const split = { editor: 0.5 };
try {
  const saved = Number(localStorage.getItem("tex.editorSplit"));
  if (saved >= EDITOR_SPLIT_MIN && saved <= EDITOR_SPLIT_MAX) split.editor = saved;
} catch { /* storage may be unavailable */ }

function applySplit() {
  const main = document.querySelector("main");
  main.style.setProperty("--editor-fr", `${split.editor}fr`);
  main.style.setProperty("--pdf-fr", `${1 - split.editor}fr`);
  try { localStorage.setItem("tex.editorSplit", String(split.editor)); } catch { /* ignore */ }
}

{
  const grip = $("editorGrip");
  grip.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    grip.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startSplit = split.editor;
    const move = (e) => {
      // What the two panes share: the grid's content width minus the sidebar
      // and the two 12px gaps. Dragging the boundary by d pixels moves the
      // share by d over that span.
      const main = document.querySelector("main");
      const span = main.clientWidth - $("sidebar").getBoundingClientRect().width - 24;
      if (span <= 0) return;
      split.editor = Math.max(EDITOR_SPLIT_MIN,
        Math.min(startSplit + (e.clientX - startX) / span, EDITOR_SPLIT_MAX));
      applySplit();
    };
    const done = () => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", done);
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", done);
  });
}

applySplit();

renderTree();
applySidebar();

/** A new project starts with something to compile rather than with nothing. */
async function starterDocument() {
  const starter =
    "\\documentclass{article}\n\\begin{document}\nHello, paper.\n\\end{document}\n";
  await texFiles.write(guestRun, state.emulator, {
    path: "main.tex", bytes: toBytes(starter)
  });
  await refreshFiles();
}

async function openFile(name) {
  if (state.currentFile && state.dirty) await saveNow();
  const bytes = await texFiles.read(guestRun, state.emulator, { path: name });
  const text = new TextDecoder().decode(bytes);
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  state.currentFile = name;
  state.dirty = false;
  $("savestate").textContent = name;
  termPlaceholder();
  clearDiagnostics();
  await refreshFiles();
}

// --- bringing a document in -------------------------------------------------------

/**
 * A paper is not one file: it is a root document plus what it includes, and
 * the includes live in subdirectories with their names intact. The picker is
 * a directory, not a multi-file select, because only a directory carries
 * `webkitRelativePath` -- which is the tree -- and flattening `generated/tab.tex`
 * to `tab.tex` would break every \\input that names it. Binary files (figures)
 * come through the same path as sources; the writer takes bytes.
 */
$("addFiles").addEventListener("click", () => $("addFilesInput").click());

$("addFilesInput").addEventListener("change", async (event) => {
  const files = [...event.target.files];
  event.target.value = "";
  if (!files.length) return;
  if (!state.booted) { status("Boot a machine first.", "bad"); return; }
  enable(["addFiles"], false);
  try {
    let done = 0;
    for (const file of files) {
      // The picker prefixes the chosen folder's own name; the project is the
      // folder's contents, not the folder.
      const relative = (file.webkitRelativePath || file.name).split("/").slice(1).join("/");
      const path = relative || file.name;
      await texFiles.write(guestRun, state.emulator, {
        path,
        bytes: new Uint8Array(await file.arrayBuffer())
      });
      if (state.project) state.project.dirty.add(path);
      if (++done % 5 === 0 || done === files.length) {
        status(`Added ${done} of ${files.length} files.`, "idle");
      }
    }
    // The bytes are on the disk now; putting them on the branch takes a sync
    // of its own. Nothing later in this handler schedules one, so a session
    // that only added files and closed the tab would lose them at the next
    // boot, which puts the branch's state back onto the disk.
    scheduleSync();
    log(`${done} files added to the project`, "ok");
    await refreshFiles();
    // The editor may hold the previous session's text for the file that was
    // just replaced; reload whatever it was showing so nothing stale can be
    // saved over the new bytes.
    if (state.currentFile && state.files.includes(state.currentFile)) {
      await openFile(state.currentFile);
    }
    status(`Added ${done} files. Compile when ready.`, "ok");
  } catch (err) {
    report(err);
  } finally {
    enable(["addFiles"], true);
  }
});

// --- compiling --------------------------------------------------------------------

$("compile").addEventListener("click", runCompile);

async function runCompile() {
  if (!state.booted) { status("Boot a machine first.", "bad"); return; }
  if (state.compiling) return;
  state.compiling = true;
  $("compile").disabled = true;
  $("compilestate").textContent = "compiling…";
  try {
    if (state.dirty) await saveNow();
    if (!state.chrootReady) await ensureChroot();
    if (!state.provisioned) {
      const ready = await hasTexlive();
      if (!ready) throw new Error("this machine has no TeX yet — press Install TeX");
      state.provisioned = true;
    }
    if (!state.engines) await probeCompilers();

    clearTimeout(state.syncTimer);

    const compiler = $("compiler").value;
    const job = jobName();
    const stem = state.currentFile && /\.tex$/i.test(state.currentFile)
      ? state.currentFile.replace(/\.tex$/i, "")
      : null;
    if (stem && stem !== job) {
      log(`${state.currentFile} cannot be the compiled job -- only .tex files ` +
          `at the project root compile as themselves -- so main.tex compiles instead`, "warn");
    } else if (job !== "main") {
      log(`compiling ${job}.tex`, "ok");
    }
    if (compiler !== DEFAULT_COMPILER) {
      log(`the compiler menu selects ${compiler}; it runs instead of pdflatex`);
    }

    // XeTeX finds a font a document names through fontconfig, and fontconfig
    // has to be told where the TeX tree keeps fonts. Once per session is
    // enough; the write is idempotent either way. It is written for lualatex
    // too: luaotfload keeps its own database of what was on disk at bake
    // time, and the registration is what its fontconfig-backed lookups read.
    if ((compiler === "xelatex" || compiler === "lualatex") && !state.fontconfigReady) {
      try {
        await alpineModule.ensureTexmfFontconfig(guestRun);
        state.fontconfigReady = true;
      } catch (err) {
        log("could not register the TeX font tree with fontconfig: " + err.message, "warn");
      }
    }

    const result = await compile(guestRun, state.emulator, {
      job,
      compiler,
      autoInstall: await autoInstaller(),
      onStep: (e) => {
        // Steps of a nested compile -- the other document of a cross-reference
        // pair -- name that document on every line, so the console never
        // reads as if this document's own passes ran twice.
        const dep = e.dependency ? `${e.dependency}: ` : "";
        if (e.type === "pass") {
          log(`${dep}pass ${e.pass}: ${e.ms} ms, exit ${e.code}` +
              (e.errors ? `, ${e.errors} error${e.errors > 1 ? "s" : ""}` : "") +
              (e.attempts > 1 ? ` (${e.attempts} attempts)` : ""));
        }
        if (e.type === "bibtex") log(`${dep}bibtex: ${e.ms} ms, exit ${e.code}`);
        if (e.type === "xref-build") {
          log(`compiling ${e.job}.tex first — ${e.file} is missing or out of date`);
        }
        if (e.type === "xref") {
          log(`${e.file}: ${e.labels} labels from ${e.from}.aux for ${e.reader}.tex`, "ok");
        }
        if (e.type === "xref-failed") {
          log(`${e.file} could not be built from ${e.job}.tex — ` +
              `pointers into it print ?? until it compiles` +
              (e.message ? ` (${e.message})` : ""), "warn");
        }
        if (e.type === "convert") {
          log(`${e.engine}: ${e.ms} ms, exit ${e.code}` +
              (e.code === 0 ? " — the DVI became a PDF" : ""), e.code === 0 ? "" : "warn");
        }
        if (e.type === "installed") {
          const what = e.added.length
            ? `${e.added.length} installed`
            : "already on the disk";
          log(`${e.packages.join(", ")} for ${e.files.join(", ")} — ${what}`,
              e.added.length ? "ok" : "");
        }
        if (e.type === "missing") {
          log(`nothing in this image provides ${e.files.join(", ")}`, "warn");
        }
        if (e.type === "install-failed") {
          log(`installing ${e.packages.join(", ")} failed: ${e.message}`, "bad");
        }
      }
    });

    state.lastResult = result;
    state.synctexDoc = result.synctex;
    showDiagnostics(result.log);
    showPasses(result);

    // Some failures are not about the machine. fontspec cannot run under
    // pdflatex at all and no install changes that, so the console says what
    // the fix is instead of leaving the fatal error as the last word.
    if (result.log.errors.some((e) => /requires either XeTeX/.test(e.message))) {
      log("fontspec needs XeLaTeX or LuaLaTeX, not pdfLaTeX — the compiler menu " +
          "offers those engines where the machine carries them, and mathptmx " +
          "gives a Times look under pdflatex", "warn");
    }

    // A DVI engine converts through dvipdfmx when the machine carries it --
    // the same move as Overleaf's LaTeX option, whose latexmk rule is -pdfdvi.
    // Without a converter there is no PDF to show, and the DVI itself is what
    // Download hands over.
    if (result.dvi && !result.pdf) {
      log("latex wrote a DVI and this machine cannot turn it into a PDF — " +
          "dvipdfmx is not installed; Download saves the DVI", "warn");
    }

    await showPdf(result.pdf);

    const pages = result.log.pages === null ? "no pages" : `${result.log.pages} pages`;
    const errors = result.log.errors.length;
    const cites = result.log.citations.length;
    $("compilestate").textContent = errors
      ? `${errors} error${errors > 1 ? "s" : ""}`
      : `${pages} in ${(result.totalMs / 1000).toFixed(1)} s`;
    status(errors
      ? `Compiled with ${errors} error${errors > 1 ? "s" : ""}.`
      : `Compiled: ${pages}, ${(result.totalMs / 1000).toFixed(1)} s.` +
        (cites ? ` ${cites} citation${cites > 1 ? "s" : ""} still undefined.` : ""),
      errors ? "bad" : cites ? "warn" : "ok");
    enable(["publish"], !!result.pdf);
    enable(["downloadPdf"], !!result.pdf || !!result.dvi);
    enable(["showInPdf"], !!result.synctex);

    // The disk just changed under the compile's feet; put the result on the branch.
    scheduleSync();
  } catch (err) {
    report(err);
    $("compilestate").textContent = "failed";
  } finally {
    state.compiling = false;
    $("compile").disabled = false;
  }
}

/**
 * The compiled artifact as a file on the user's machine.
 *
 * The bytes are already in hand -- the viewer renders from them -- so this is
 * a Blob and a synthetic click, not a disk round trip. The object URL is
 * revoked after the click has had its chance to start the download; revoking
 * it synchronously can cancel the transfer before it begins. Which artifact
 * it is depends on the compiler setting: pdfLaTeX, XeLaTeX and LuaLaTeX write
 * a PDF, while LaTeX on a machine without dvipdfmx hands back the DVI.
 */
$("downloadPdf").addEventListener("click", () => {
  const result = state.lastResult;
  const bytes = result && (result.pdf || result.dvi);
  if (!bytes) { status("Compile first.", "bad"); return; }
  // The result carries the job and the artifact it came from: the open file
  // can have moved on, and the extension is the artifact's, not a default.
  const ext = result.pdf ? "pdf" : "dvi";
  const name = `${result.job || jobName()}.${ext}`;
  const blob = new Blob([bytes], { type: result.pdf ? "application/pdf" : "application/x-dvi" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  status(`Downloading ${name}.`, "ok");
});

/**
 * The package resolver the compile uses, built once per boot.
 *
 * Two files bake this in beside the machine's package repository: owner.map
 * says which package ships which resource file, and repo.json says each
 * package's file name and the packages here it depends on. Both are written
 * by the image builder, so installing from the repository needs no network.
 * The page also fetches the repository index served beside it -- spikes/tex/
 * repo/, refresh-repo.mjs -- and merges it over the baked one: a package
 * added to extras/ after the image was built (a font make-apk.mjs packed) is
 * then installable too, its archive fetched from the same static origin and
 * staged onto the disk before apk runs. A machine built the old way -- a
 * blank disk, or one provisioned before images existed -- has no baked index
 * and the served one alone is enough; when there is neither, a missing file
 * is the error it always was.
 */
async function autoInstaller() {
  if (state.imagePackages !== undefined) return state.imagePackages;
  state.imagePackages = null;
  try {
    const dir = alpineModule.CACHE.replace(/^\//, "");
    const read = async (name) =>
      new TextDecoder().decode(await texFiles.readDiskFile(guestRun, state.emulator, { path: `${dir}/${name}` }));
    let disk = null;
    try {
      disk = {
        map: parseOwnerMap(await read("owner.map")),
        repo: new Map(Object.entries(JSON.parse(await read("repo.json"))))
      };
    } catch {
      // Nothing baked beside this machine's image; the served index may still
      // carry everything.
    }
    const served = await servedIndex();
    const { map, repo, staged } = mergeInstallIndex(disk, served);
    if (map.size && repo.size) {
      log(`the machine carries ${repo.size} installable packages and ${map.size} package-file mappings`);
      const beyond = [...repo.keys()].filter((name) => !staged.has(name));
      if (beyond.length) {
        log(`the served repository adds ${beyond.length === 1 ? "a package" : "packages"} ` +
            `the machine does not carry yet: ${beyond.join(", ")}`);
      }
      state.imagePackages = {
        map,
        maxRounds: 3,
        installable: new Set(repo.keys()),
        install: async (names) => {
          // The bytes a staged install lacks: fetched from the app's own
          // origin, written into the 9p share, and copied onto the disk the
          // same way provisioning stages its packages. A staged package stays
          // staged: the file is on the disk from here on, whether or not the
          // apk run after it succeeds.
          for (const name of packagesToFetch(names, repo, staged)) {
            const entry = repo.get(name);
            const bytes = await fetchArrayBuffer(PROFILE.repoPackagesUrl + entry.file);
            await state.emulator.create_file(entry.file, new Uint8Array(bytes));
            await alpineModule.stage(guestRun, { name: entry.file });
            staged.add(name);
            log(`fetched ${entry.file} from the served repository (${(bytes.byteLength / 1048576).toFixed(1)} MB)`);
          }
          return alpineModule.installFromRepo(guestRun, { names, repo });
        }
      };
    }
  } catch {
    // No repository to install from; compile exactly as before.
  }
  return state.imagePackages;
}

/**
 * The repository index served beside the app, or null where there is none.
 * Missing files are not an error: a deployment without the spike's artifacts
 * compiles exactly as it did before this existed.
 */
async function servedIndex() {
  try {
    const get = async (name) => {
      const response = await fetch(PROFILE.repoIndexUrl + name);
      if (!response.ok) return null;
      return await response.text();
    };
    const [ownerText, repoText] = await Promise.all([get("owner.map"), get("repo.json")]);
    if (!ownerText || !repoText) return null;
    return {
      map: parseOwnerMap(ownerText),
      repo: new Map(Object.entries(JSON.parse(repoText)))
    };
  } catch {
    return null;
  }
}

/**
 * The file the chain compiles: the one open in the editor, when it is a .tex
 * file at the project root, and main.tex otherwise.
 *
 * The name is the user's, spaces and dots included -- a measured guest run
 * compiled "Resume v0.2.tex" with pdflatex, xelatex and bibtex, artifacts
 * under the same name -- and what checkJob still refuses is what quoting
 * cannot carry, never the character set. A document in a subdirectory is not
 * compiled as itself yet: its artifacts would land beside it, and the chain
 * reads them from the project root.
 */
function jobName() {
  const file = state.currentFile;
  if (file && /\.tex$/i.test(file)) {
    const stem = file.replace(/\.tex$/i, "");
    try { return checkJob(stem); } catch { return "main"; }
  }
  return "main";
}

async function releaseChrootMounts() {
  if (!state.chrootReady) return;
  // These are kernel state: leaving them mounted would commit a filesystem
  // with /proc and /dev grafted into it. Sync unmounts them before sealing
  // the disk; the next compile puts them back through ensureChroot().
  await alpineModule.release_(guestRun);
}

function showPasses(result) {
  const el = $("passes");
  el.innerHTML = "";
  for (const p of result.passes) {
    const row = document.createElement("div");
    row.className = "p";
    row.innerHTML = `<span>pass ${p.pass}</span><b>${(p.ms / 1000).toFixed(1)} s</b>` +
                    `<span>exit ${p.code}</span>`;
    el.appendChild(row);
  }
  if (result.bibtex && result.bibtex.ran) {
    const row = document.createElement("div");
    row.className = "p";
    row.innerHTML = `<span>bibtex</span><b>${(result.bibtex.ms / 1000).toFixed(1)} s</b>` +
                    `<span>exit ${result.bibtex.code}</span>`;
    el.appendChild(row);
  }
  if (result.convert && result.convert.ran) {
    const row = document.createElement("div");
    row.className = "p";
    row.innerHTML = `<span>DVI to PDF</span><b>${(result.convert.ms / 1000).toFixed(1)} s</b>` +
                    `<span>exit ${result.convert.code}</span>`;
    el.appendChild(row);
  }
  // An xref file is a pass's product too, and it is the row that explains why
  // a pointer into another document stopped printing ??.
  for (const xref of result.xrefs || []) {
    const row = document.createElement("div");
    row.className = "p";
    const file = document.createElement("span");
    file.textContent = xref.file;
    const labels = document.createElement("b");
    labels.textContent = `${xref.labels} labels`;
    const from = document.createElement("span");
    from.textContent = `from ${xref.from}.aux`;
    row.append(file, labels, from);
    el.appendChild(row);
  }
}

// --- diagnostics --------------------------------------------------------------------

function clearDiagnostics() {
  view.dispatch(setDiagnostics(view.state, []));
  $("diagnostics").innerHTML = "";
}

function showDiagnostics(logResult) {
  const diagnostics = [];
  const items = [];

  // A diagnostic needs a range the gutter can hang off. A message with no line
  // of its own -- a package complaint, a warning about the run rather than the
  // source -- hangs off the first line rather than nowhere.
  const rangeFor = (line) => {
    const doc = view.state.doc;
    const clamped = clampLine(line);
    if (clamped) {
      const target = doc.line(clamped);
      return { from: target.from, to: target.to };
    }
    return { from: 0, to: Math.min(1, doc.length) };
  };

  for (const error of logResult.errors) {
    diagnostics.push({ ...rangeFor(error.line), severity: "error", message: error.message });
    items.push({ severity: "error", line: error.line, file: error.file, message: error.message });
  }
  for (const warning of logResult.warnings) {
    if (warning.kind === "rerun") continue;
    diagnostics.push({ ...rangeFor(warning.line), severity: "warning", message: warning.message });
    items.push({ severity: "warning", line: warning.line, file: warning.file, message: warning.message });
  }

  view.dispatch(setDiagnostics(view.state, diagnostics));

  const el = $("diagnostics");
  el.innerHTML = "";
  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "d";
    empty.textContent = "No problems reported.";
    el.appendChild(empty);
    return;
  }
  for (const item of items) {
    const row = document.createElement("div");
    row.className = `d ${item.severity}`;
    const where = document.createElement("span");
    where.className = "where";
    // The log's file stack names the innermost file being read, which may be a
    // class or a package. Only a line in a file the editor can open is worth
    // putting a click on.
    where.textContent = (item.line ? `line ${item.line}` : "—") +
                        (item.file && item.file !== state.currentFile ? ` · ${item.file}` : "");
    const message = document.createElement("span");
    message.textContent = item.message;
    row.append(where, message);
    row.addEventListener("click", async () => {
      if (item.file && item.file !== state.currentFile && state.files.includes(item.file)) {
        await openFile(item.file);
      }
      gotoLine(item.line);
    });
    el.appendChild(row);
  }
}

function clampLine(line) {
  if (!line || line < 1) return null;
  return Math.min(line, view.state.doc.lines);
}

/**
 * Put the editor on a line, scrolled into view. The line is selected, not
 * just pointed at: SyncTeX knows lines, not words, and a collapsed caret at
 * the line start made a click in the PDF look like nothing happened.
 */
function gotoLine(line) {
  const clamped = clampLine(line);
  if (!clamped) return;
  const target = view.state.doc.line(clamped);
  view.dispatch({
    selection: { anchor: target.from, head: target.to },
    scrollIntoView: true
  });
  view.focus();
}

// --- the PDF ------------------------------------------------------------------------

let pdfViewport = null;

async function showPdf(bytes) {
  if (!bytes) {
    $("pageLabel").textContent = "";
    enable(["prevPage", "nextPage"], false);
    return;
  }
  if (state.pdfDoc) { try { await state.pdfDoc.destroy(); } catch { /* ignore */ } }
  // pdf.js takes ownership of the buffer it is given, so hand it a copy: the
  // bytes also belong to the compile result, which the publish button reuses.
  state.pdfDoc = await pdfjs.getDocument({ data: bytes.slice() }).promise;
  $("pageLabel").textContent = `1 / ${state.pdfDoc.numPages}`;
  enable(["prevPage", "nextPage"], true);
  await renderPage(1);
}

async function renderPage(number) {
  state.pageNumber = number;
  state.pdfPage = await state.pdfDoc.getPage(number);
  const viewport = state.pdfPage.getViewport({ scale: state.pdfScale });
  pdfViewport = viewport;
  const canvas = $("pdfcanvas");
  const context = canvas.getContext("2d");
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  await state.pdfPage.render({ canvasContext: context, viewport }).promise;
  $("pageLabel").textContent = `${number} / ${state.pdfDoc.numPages}`;
  $("synctexHighlight").style.display = "none";
}

$("prevPage").addEventListener("click", () => {
  if (state.pageNumber > 1) renderPage(state.pageNumber - 1).catch(report);
});
$("nextPage").addEventListener("click", () => {
  if (state.pdfDoc && state.pageNumber < state.pdfDoc.numPages) {
    renderPage(state.pageNumber + 1).catch(report);
  }
});

/**
 * The project file a synctex input path names. The compiler records inputs
 * the way it opened them -- `main.tex`, `./chapters/intro.tex`, or an
 * absolute path for a file fetched from texmf -- so the comparison is by
 * path suffix, and only project files can match: a click into typeset class
 * boilerplate has no source file to open.
 */
function projectFileFor(inputPath) {
  const norm = inputPath.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
  return state.files.find((f) => norm === f || norm.endsWith(`/${f}`)) ||
         state.files.find((f) => f.endsWith(`/${norm}`)) || null;
}

/**
 * Click in the PDF, land in the source. The click arrives in CSS pixels over
 * a canvas the stylesheet may have shrunk, so it is scaled back to the
 * canvas's own coordinate system, the viewport turns that into PDF points,
 * y is flipped (viewers count it up from the bottom, synctex down from the
 * top), the units are bridged (PDF big points to TeX points to synctex sp),
 * and the nearest mark on that page names the line. The mark also names the
 * file it came from, so text typeset from an \input chapter opens that
 * chapter before the line is highlighted -- otherwise the jump would
 * highlight the same line number of whatever file happened to be open.
 */
$("pdfcanvas").addEventListener("click", async (event) => {
  if (!state.synctexDoc || !pdfViewport) return;
  const canvas = $("pdfcanvas");
  const rect = canvas.getBoundingClientRect();
  const [pdfX, pdfY] = pdfViewport.convertToPdfPoint(
    (event.clientX - rect.left) * (canvas.width / rect.width),
    (event.clientY - rect.top) * (canvas.height / rect.height)
  );
  // The viewport's own origin in PDF space is the page's top corner, so the
  // flip is one subtraction whatever the page's size is.
  const [, topY] = pdfViewport.convertToPdfPoint(0, 0);
  const synctexX = pdfX * TEX_PT_PER_BP * SP_PER_POINT;
  const synctexY = (topY - pdfY) * TEX_PT_PER_BP * SP_PER_POINT;
  const mark = fromPdfPoint(state.synctexDoc, state.pageNumber, synctexX, synctexY);
  if (!mark) return;

  const inputPath = mark.tag != null ? state.synctexDoc.files[String(mark.tag)] : null;
  const file = inputPath ? projectFileFor(inputPath) : null;
  if (file && file !== state.currentFile) {
    try { await openFile(file); } catch (err) { report(err); return; }
  }
  gotoLine(mark.line);
});

/** The other direction: this line's place in the PDF, highlighted. */
$("showInPdf").addEventListener("click", async () => {
  if (!state.synctexDoc || !state.pdfDoc) return;
  const line = view.state.doc.lineAt(view.state.selection.main.from).number;
  // Pinned to the open file: line numbers are per-file, and the nearest
  // anchor above is only this line's neighbor within its own document.
  const point = toPdfPoint(state.synctexDoc, line, tagForFile(state.synctexDoc, state.currentFile));
  if (!point) { status("Synctex has nothing for that line.", "warn"); return; }
  if (point.page !== state.pageNumber) await renderPage(point.page);

  const tex = toPoints(point);
  // Synctex y is from the page's top, PDF y from the bottom: flip it back
  // before the viewport maps the point to canvas pixels.
  const [, topY] = pdfViewport.convertToPdfPoint(0, 0);
  const [vx, vy] = pdfViewport.convertToViewportPoint(
    tex.x / TEX_PT_PER_BP, topY - tex.y / TEX_PT_PER_BP
  );
  // vx, vy are in the canvas's own pixels. The stylesheet may display the
  // canvas smaller, and the pane scrolls, so both are folded into the final
  // offset from the pane's box.
  const canvas = $("pdfcanvas");
  const canvasRect = canvas.getBoundingClientRect();
  const paneRect = $("pdfpane").getBoundingClientRect();
  const cssX = vx * (canvasRect.width / canvas.width);
  const cssY = vy * (canvasRect.height / canvas.height);
  const marker = $("synctexHighlight");
  marker.style.left = `${canvasRect.left - paneRect.left + cssX - 30}px`;
  marker.style.top = `${canvasRect.top - paneRect.top + cssY - 9}px`;
  marker.style.width = "60px";
  marker.style.height = "18px";
  marker.style.display = "block";
});

// --- sync ------------------------------------------------------------------------

/**
 * Put the workspace's changed sources on the branch as ordinary files.
 *
 * The disk sync commits the machine -- chunks that only restore as a whole.
 * This commits the document itself, under project/ on the same branch: .tex
 * and .bib as plain blobs a diff can show. Build outputs are left out on
 * purpose (they regenerate), and the PDF stays a publish decision.
 *
 * With no index yet the whole workspace is the change, not just what this
 * session touched: that is what makes a machine whose files have only ever
 * lived in disk chunks readable on its first sync under this code. After
 * that, only paths this session saved are read back and sent, so a save
 * costs the requests for one file and not for the project.
 *
 * A failure is not fatal: the dirty set survives it, the next sync retries,
 * and it must never break the machine sync that ran before it.
 */
async function commitProject({ message } = {}) {
  if (!state.project || !state.host || !state.machine) return;
  // No lease means another tab owns the branch; this one runs the machine
  // but does not write it, and that includes the project lane.
  if (!state.syncable) return;

  const index = state.project.index;
  const dirty = state.project.dirty;
  const adopting = index.size === 0;
  const paths = new Set(dirty);
  if (adopting) {
    for (const path of state.files) paths.add(path);
  }
  if (!paths.size) return;

  const writes = [];
  const removes = [];
  for (const path of paths) {
    if (projectModule.isBuildOutput(path)) continue;
    // An artifact, not a source: publishing is the lane that carries PDFs.
    if (adopting && path.toLowerCase().endsWith(".pdf")) continue;
    const bytes = await texFiles.maybeRead(guestRun, state.emulator, { path });
    if (bytes === null) removes.push(path);
    else writes.push({ path, bytes });
  }
  try {
    const result = await projectModule.commit(state.host, {
      branch: state.machine.branch, writes, removes, index, message
    });
    state.project.index = result.index;
    dirty.clear();
    if (result.commit) {
      log(`project: ${result.files} file${result.files === 1 ? "" : "s"} ` +
          `-> ${result.commit.slice(0, 8)}`, "ok");
    }
  } catch (err) {
    log("project: push failed — " + err.message + "; the next sync retries it", "warn");
  }
}

$("sync").addEventListener("click", () => doSync({}).catch(report));

async function doSync({ autosave = false } = {}) {
  // One sync at a time: the debounced autosave can be in flight when the Sync
  // button is pressed, and two syncs racing on one branch spend their conflict
  // replays on each other. Every caller joins the same queue, and the button
  // answers for the whole wait, not just for its own turn.
  if (!autosave) $("sync").disabled = true;
  const run = state.syncQueue.then(
    () => doSyncOnce({ autosave }),
    () => doSyncOnce({ autosave })
  );
  state.syncQueue = run.catch(() => {});
  return run.finally(() => { if (!autosave) $("sync").disabled = false; });
}

async function doSyncOnce({ autosave = false } = {}) {
  if (!state.machine) return;
  if (state.dirty) await saveNow();
  clearTimeout(state.syncTimer);
  let result;
  try {
    await releaseChrootMounts();
    state.chrootReady = false;
    result = await state.machine.sync({
      message: autosave ? "autosave" : undefined
    });
    if (result.skipped) {
      if (!autosave) status("Nothing to sync.", "idle");
    } else {
      log(`${result.chunks} chunks, ${result.uploaded} uploaded, ` +
          `${(result.bytesUploaded / 1048576).toFixed(2)} MB in ${result.seconds.toFixed(1)} s ` +
          `-> ${result.commit.slice(0, 8)}`, "ok");
      if (!autosave) status(`Synced to ${result.commit.slice(0, 8)}.`, "ok");
    }
    // The machine is on the branch; put its document there too, as files.
    await commitProject();
  } catch (err) {
    if (err instanceof ConflictError) {
      log("another writer moved the branch first; reload and reapply your edits", "bad");
      status("Conflicting writers.", "bad");
      // The caller asked whether the latest state reached the branch, and the
      // answer has to be a value of its own: nothing was committed, which is
      // not the same as an error about the winner's writes.
      return null;
    } else {
      throw err;
    }
  }
  return result;
}

// --- publish ---------------------------------------------------------------------

/**
 * The PDF as a page anyone can open, on a ref of its own. A site published
 * from a machine goes next to the disk rather than on it: the disk lane holds
 * chunks whose names are content hashes, and no static host serves that. A
 * commit of ordinary blobs under ordinary paths is a shape every host already
 * understands.
 */
$("publish").addEventListener("click", async () => {
  if (!state.lastResult || !state.lastResult.pdf) { status("Compile first.", "bad"); return; }
  $("publish").disabled = true;
  try {
    const [owner, repo] = $("repo").value.trim().split("/");
    const siteBranch = `${$("branch").value.trim()}-site`;
    const job = state.lastResult.job || jobName();
    const index =
      "<!doctype html><meta charset=utf-8>" +
      `<title>${job}</title>` +
      "<body style=\"font:15px ui-monospace,monospace;max-width:64ch;margin:40px auto\">" +
      `<h1>${job}</h1>` +
      `<p><a href="./paper.pdf\">The compiled paper (PDF)</a></p>` +
      `<p>Published from <code>${owner}/${repo}</code>, branch <code>${siteBranch}</code>.</p>` +
      "</body>";
    const result = await publish({
      host: state.host,
      branch: siteBranch,
      orphan: true,
      message: `publish ${job}`,
      files: [
        { path: "index.html", bytes: toBytes(index) },
        { path: "paper.pdf", bytes: state.lastResult.pdf }
      ]
    });
    log(`published ${result.files} files to ${siteBranch} at ${result.commit.slice(0, 8)}`, "ok");
    status(`Published to ${siteBranch}.`, "ok");
  } catch (err) {
    report(err);
  } finally {
    $("publish").disabled = false;
  }
});

// --- the bottom panel -------------------------------------------------------------

/**
 * Three views of one machine, under the work area the way editors keep their
 * panels: the Terminal is the guest's serial console with an input line on it,
 * the Console is what this page is doing with the guest, and the Boot log is
 * the kernel's output from power-on, kept apart because everything after the
 * shell prompt is noise to someone reading it. ("Boot log" is the name
 * suggested for it; kernel log, dmesg and serial console all say the same.)
 *
 * The panel is resized by dragging its top edge and folded with the chevron;
 * both, the chosen tab and the height, survive a reload. It never grows with
 * its content: each tab scrolls internally.
 */
const PANEL_MIN_HEIGHT = 130;
const panel = { tab: "term", height: 250, collapsed: false, bootLines: 0, bootCapturing: false };
try {
  panel.tab = localStorage.getItem("tex.panelTab") || panel.tab;
  const savedHeight = Number(localStorage.getItem("tex.panelHeight"));
  if (savedHeight >= PANEL_MIN_HEIGHT) panel.height = savedHeight;
  panel.collapsed = localStorage.getItem("tex.panelCollapsed") === "1";
} catch { /* storage may be unavailable */ }

function applyPanel() {
  const el = $("panel");
  el.style.height = panel.collapsed ? "" : `${panel.height}px`;
  el.classList.toggle("collapsed", panel.collapsed);
  $("panelToggle").innerHTML = panel.collapsed ? "&#9656;" : "&#9662;";
  for (const tab of document.querySelectorAll("#panel .tab")) {
    tab.classList.toggle("active", tab.dataset.pane === panel.tab);
  }
  for (const pane of document.querySelectorAll("#panel .tabpane")) {
    const active = pane.id === `pane-${panel.tab}`;
    pane.classList.toggle("active", active);
    // A hidden terminal cannot scroll itself while output arrives, so on the
    // way back into view it rejoins the tail unless the reader had scrolled
    // up to read something.
    if (active && panel.tab === "term" && state.terminal) {
      const el = state.terminal.el;
      const following = el.scrollTop === 0 ||
        el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      if (following) el.scrollTop = el.scrollHeight;
    }
  }
  try {
    localStorage.setItem("tex.panelTab", panel.tab);
    localStorage.setItem("tex.panelHeight", String(panel.height));
    localStorage.setItem("tex.panelCollapsed", panel.collapsed ? "1" : "");
  } catch { /* ignore */ }
}

/** Bring a tab to the front, unfolding the panel if it was put away. */
function showPanel(tab) {
  panel.tab = tab;
  panel.collapsed = false;
  applyPanel();
  if (tab === "term" && state.booted) $("termInput").focus();
}

for (const tab of document.querySelectorAll("#panel .tab")) {
  tab.addEventListener("click", () => showPanel(tab.dataset.pane));
}
$("panelToggle").addEventListener("click", () => {
  panel.collapsed = !panel.collapsed;
  applyPanel();
});
$("panelClear").addEventListener("click", () => {
  if (panel.tab === "term") {
    if (state.terminal) state.terminal.clear();
  } else if (panel.tab === "console") {
    $("log").innerHTML = "";
  } else {
    $("bootlog").textContent = "";
    panel.bootLines = 0;
  }
});

{
  const grip = $("panelGrip");
  grip.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    grip.setPointerCapture(event.pointerId);
    const startY = event.clientY;
    const startHeight = panel.height;
    const move = (e) => {
      panel.height = Math.max(PANEL_MIN_HEIGHT,
        Math.min(startHeight + Math.round(startY - e.clientY), Math.round(innerHeight * 0.7)));
      applyPanel();
    };
    const done = () => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", done);
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", done);
  });
}

applyPanel();

$("term").addEventListener("focus", () => {
  if (state.terminal) { state.terminal.showCursor = true; state.terminal.render(); }
});
$("term").addEventListener("blur", () => {
  if (state.terminal) { state.terminal.showCursor = false; state.terminal.render(); }
});

// --- the boot log -----------------------------------------------------------------

/** Capture starts before the machine's first byte and stops at the prompt. */
function startBootLog() {
  $("bootlog").textContent = "";
  panel.bootLines = 0;
  panel.bootCapturing = true;
  showPanel("console");
}
function stopBootLog() { panel.bootCapturing = false; }

/**
 * The kernel says nothing on the serial line this image boots with, so the
 * ring buffer is fetched once at the prompt and folded into the boot log.
 * Through the share, not the console: dmesg is tens of kilobytes and the
 * console's tail window is 400 characters. A boot must not fail over its own
 * log, so every mishap in here is swallowed.
 */
async function captureDmesg() {
  const name = `dmesg-${Date.now().toString(36)}.txt`;
  try {
    await guestRun(`dmesg > /mnt/${name} 2>&1; echo rc=$?`,
      { until: (tail) => /rc=\d/.test(tail), timeoutMs: 30000 });
    const bytes = await state.emulator.read_file(name);
    const text = new TextDecoder().decode(bytes).trimEnd();
    if (text) {
      appendBootLog("");
      appendBootLog("--- kernel ring buffer (dmesg) ---");
      for (const line of text.split(/\r?\n/)) appendBootLog(line);
    }
    await guestRun(`rm -f /mnt/${name}; echo rc=$?`,
      { until: (tail) => /rc=\d/.test(tail), timeoutMs: 30000 });
  } catch { /* a convenience, not a promise */ }
}

/** One completed console line, straight from the terminal's own reader. */
function appendBootLog(text) {
  const pre = $("bootlog");
  pre.appendChild(pre.ownerDocument.createTextNode(text + "\n"));
  if (++panel.bootLines > 2000) {
    pre.removeChild(pre.firstChild);
    panel.bootLines = 2000;
  }
}

// --- the terminal input -------------------------------------------------------------

let termBusy = false;
let termInterrupted = false;
let termIndex = 0;
const termHistory = [];

/** Send Ctrl+C down the console: the guest's foreground job is interrupted. */
function interruptGuest() {
  if (!state.emulator) return;
  try { state.emulator.serial0_send("\x03"); } catch { /* machine may be gone */ }
}

/** The prompt line names the directory commands run in and the open file. */
function termPlaceholder() {
  const open = state.currentFile ? ` — ${state.currentFile} is open` : "";
  $("termInput").placeholder =
    `command — runs in the machine's TeX chroot at /project${open}; ↑ history`;
}

async function runTerminalCommand(line) {
  if (!line.trim()) return;
  if (termBusy) {
    // Not silently: the line stays in the box, and the way out is named.
    status("A command is still running — Ctrl+C interrupts it.", "warn");
    return;
  }
  if (!state.booted) { status("Boot a machine first.", "bad"); return; }

  // The command runs inside the machine's TeX chroot, in /project: that is
  // where the .tex files live and where pdflatex and bibtex can be found, so
  // `ls` lists the paper and `pdflatex the-file.tex` just works. Each line is
  // its own invocation, so a `cd` halfway through one cannot strand the next.
  const command = `cd /project && ${line.trim()}`;
  // The line the console will actually carry, wrapper and all: a command that
  // would cross the guest's limit has to be refused here, not wedge the shell.
  // `</dev/null` is what alpine.inside() sends, and it matters most here: a
  // program left reading the console (a bare `latex`) would otherwise take
  // every line typed after it as its own input.
  const wire = `chroot ${fsModule.MOUNTPOINT} /bin/sh -c '` +
    `${command.replace(/'/g, "'\\''")}' </dev/null 2>&1; echo rc=$?`;
  if (wire.length > MAX_LINE_BYTES) {
    log(`terminal: that command travels as ${wire.length} bytes and the guest's ` +
        `console drops a line past ${MAX_LINE_BYTES}`, "bad");
    status("Command too long for the guest console.", "bad");
    return;
  }

  termHistory.push(line.trim());
  termIndex = termHistory.length;
  termBusy = true;
  termInterrupted = false;
  $("termInput").value = "";
  // The box stays enabled on purpose: a disabled input cannot hear the one
  // keystroke that helps, Ctrl+C. Enter while busy gets the hint above.
  $("termInput").placeholder = "running… — Ctrl+C interrupts";
  try {
    // Sync unmounts the chroot's kernel mounts; put them back before using it.
    if (!state.chrootReady) await ensureChroot();
    // Sent on the console rather than through alpine.inside(): a run the user
    // can interrupt has to end when the interrupt lands, and the `rc=` marker
    // never comes once Ctrl+C has killed the line that would have printed it.
    // So completion is the marker or, only after an interrupt, the prompt.
    const output = await guestRun(wire, {
      timeoutMs: 10 * 60 * 1000,
      until: (tail) => /rc=\d/.test(tail) || (termInterrupted && fsModule.atPrompt(tail))
    });
    const exits = output.match(/rc=(\d+)/g);
    const code = exits ? Number(exits[exits.length - 1].slice(3)) : null;
    if (code === null) log("terminal: interrupted", "warn");
    else if (code !== 0) log(`terminal: "${line.trim()}" exited ${code}`, "warn");
  } catch (err) {
    // A run can fail while its command still owns the console: the timeout
    // leaves the program waiting, not the shell. One Ctrl+C hands it back;
    // without it the next line would be typed into that program.
    interruptGuest();
    log("terminal: " + err.message, "bad");
  } finally {
    termBusy = false;
    termInterrupted = false;
    termPlaceholder();
    $("termInput").focus();
  }
}

$("termInput").addEventListener("keydown", (event) => {
  // While a command runs, Ctrl+C is the way to call it off: it goes down the
  // console as the guest's own interrupt, the shell returns to a prompt, and
  // the run above concludes with the interrupt as its outcome. When nothing
  // runs, the browser's own Ctrl+C (copy) is left alone.
  if (termBusy && event.ctrlKey && (event.key === "c" || event.key === "C")) {
    event.preventDefault();
    termInterrupted = true;
    interruptGuest();
    return;
  }
  if (event.key === "Enter") {
    event.preventDefault();
    runTerminalCommand($("termInput").value);
    return;
  }
  if (event.key === "ArrowUp") {
    event.preventDefault();
    if (termIndex > 0) { termIndex--; $("termInput").value = termHistory[termIndex]; }
    return;
  }
  if (event.key === "ArrowDown") {
    event.preventDefault();
    if (termIndex < termHistory.length - 1) {
      termIndex++;
      $("termInput").value = termHistory[termIndex];
    } else {
      termIndex = termHistory.length;
      $("termInput").value = "";
    }
  }
});

$("termrow").addEventListener("click", (event) => {
  if (event.target !== $("termInput")) $("termInput").focus();
});
