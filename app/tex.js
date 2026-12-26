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
import { ObjectCache, idbStore } from "../src/core/objectcache.js";
import { Lease, LeaseKeeper, uniqueHolderName, claimLease, TTL_MS } from "../src/core/lease.js";
import { V86Device, runnerFlush } from "../src/device/v86.js";
import { prefetchRanges, prefetch } from "../src/device/prefetch.js";
import { Governor } from "../src/core/governor.js";
import { Terminal } from "../src/ui/terminal.js";
import { ShellView } from "../src/ui/shell.js";
import { Speaker, beepOf } from "../src/ui/beep.js";
import { InputGate, ShellHold, submits } from "../src/guest/shellhold.js";
import * as fsModule from "../src/guest/fs.js";
import * as alpineModule from "../src/guest/alpine.js";
import { makeRunner, serialize, exclusive, cancellable, CancelledError, MAX_LINE_BYTES } from "../src/guest/runner.js";
import { bootOptions } from "./guest-image.js";
import { publish, escapeHtml } from "../src/core/publish.js";
import { PROFILE, ROOTFS_URL, ROOTFS_NAME, IMAGE, baseGeometry, bootState, stateUrl, COMPILERS, DEFAULT_COMPILER, checkJob } from "../src/tex/profile.js";
import * as texFiles from "../src/tex/files.js";
import * as projectModule from "../src/tex/project.js";
import { compile, upToDate, treeStamp, passSummary, plural, DIGEST_AFTER_MS } from "../src/tex/compile.js";
import { preambleLine } from "../src/tex/hints.js";
import * as preambleModule from "../src/tex/preamble.js";
import { EditJournal, idbJournalStore } from "../src/tex/journal.js";
import { busytexCompiler, driverFor, ASSETS as BUSYTEX_ASSETS } from "../src/tex/busytex.js";
import { KeptResults, idbResultStore } from "../src/tex/busytex-results.js";
import { registerRemote, REMOTE_CHANNEL } from "../src/tex/remote.js";
import { BiberRunner } from "../src/tex/biber.js";
import { parseOwnerMap, mergeInstallIndex, installSets, planInstall, fontPackageFiles, familyFiles } from "../src/tex/packages.js";
import * as manifestModule from "../src/core/manifest.js";
import { toPdfPoint, fromPdfPoint, toPoints, SP_PER_POINT, tagForFile, parseBytes as parseSynctex } from "../src/tex/synctex.js";
import {
  completionContext, labelsIn, bibEntries, definitionsIn, outline, outlineTree, sectionAt, includesOf,
  countWords, nonProse, foldEnd, toggleWrap, COMMANDS, ENVIRONMENTS
} from "../src/tex/assist.js";
import { zip, unzip, projectEntries } from "../src/tex/zip.js";
import { readAuth, writeAuth, clearAuth } from "../src/tex/projects.js";
import { openShare } from "./share.js";
import { merge3, mergeableText, replacement } from "../src/tex/merge.js";
import { githubAppRenewer, signinPeers } from "../src/host/session.js";
import { loadSignin } from "../src/host/signin.js";
import { asset, partsUrl } from "../src/tex/assets.js";
import { mirrorFetch } from "../src/tex/asset-paths.js";
import { idbSeedStore, takeSeed, dropSeed } from "../src/tex/seed.js";
import { labelsFromAux, plan as xrefPlan } from "../src/tex/xref.js";
import { ContainerCache, idbContainerStore, indexDigest } from "../src/tex/container-cache.js";
import { ENGINES, COMPILERS as PROJECT_COMPILERS, mainName, updateMeta, setSettings } from "../src/tex/meta.js";
import { shellEscapeNotes, machineReason, engineMismatch, parse as parseTexLog } from "../src/tex/log.js";
import { ActionsBuilder, BuildError, supportsActions, WORKFLOW_PATH, LEGACY_WORKFLOW_PATH, pdfRefProblem, latexmkRuns } from "../src/tex/actions.js";
import { chktexCommand, parseChktex, REPORT_ON_DISK } from "../src/tex/lint.js";
import { SyncPlanner } from "../src/tex/syncplan.js";
import {
  isProjectVersion, versionChanges, lineDiff, hunks, diffStat, readBlobs
} from "../src/tex/history.js";
import {
  clampZoom, stepZoom, fitWidth, layout, currentPage, anchorAt, scrollFor, pagesNear,
  searchPages, COLUMN_PADDING
} from "../src/tex/viewer.js";
import {
  applyEdit, editableText, SaveGate, DirtyPaths, Buffers, FileCopies, PendingSaves, isBinary, projectFile, placeDiagnostics,
  listDiagnostics, diagnosticSources, previewKind, guestChanges, renames, filesUnder, checkNewPath, isCompiledPdf,
  stopProblem, rememberKey, rememberedKey, forgetKey
} from "../src/tex/editing.js";
import { bridgeFetch, LINK, RESOLVER } from "../src/net/bridge.js";
import { acceptTunnel, tunnelRelay } from "../src/net/tunnel.js";
import { candidates as mainCandidates, chooseMain, needsSources, isDocument, jobOf } from "../src/tex/maindoc.js";
import { glance } from "../src/tex/glance.js";

import { Compartment, EditorState, EditorSelection, RangeSetBuilder, Annotation, Transaction } from "@codemirror/state";
import {
  EditorView, keymap, lineNumbers, highlightActiveLine, drawSelection, placeholder,
  ViewPlugin, Decoration
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { closeBrackets, closeBracketsKeymap, autocompletion, completionKeymap } from "@codemirror/autocomplete";
import { lintGutter, lintKeymap, setDiagnostics } from "@codemirror/lint";
import {
  StreamLanguage, syntaxHighlighting, HighlightStyle, bracketMatching, foldGutter, foldService, foldKeymap
} from "@codemirror/language";
import { stex } from "@codemirror/legacy-modes/mode/stex";
import { tags } from "@lezer/highlight";

import * as pdfjs from "../vendor/pdfjs/build/pdf.mjs";

pdfjs.GlobalWorkerOptions.workerSrc =
  new URL("../vendor/pdfjs/build/pdf.worker.mjs", import.meta.url).href;

// What pdf.js fetches for a PDF that needs it, from the folders it ships:
// its WebAssembly decoders (JBIG2, JPEG 2000), the standard fonts a PDF
// names without embedding, CJK CMaps and ICC profiles. Opened without
// them, a JBIG2 image was dropped, and the Type 3 glyphs drawn with such
// images: the LaTeX brochure's font sheet (sample-crop.pdf, an old
// pdfTeX PDF) showed as two empty boxes in the file view and in the
// compiled PDF, which poppler draws whole. Each is fetched only when a
// PDF asks for it.
const pdfData = (folder) => new URL(`../vendor/pdfjs/${folder}/`, import.meta.url).href;
const PDF_OPTIONS = {
  wasmUrl: pdfData("wasm"),
  standardFontDataUrl: pdfData("standard_fonts"),
  cMapUrl: pdfData("cmaps"),
  iccUrl: pdfData("iccs")
};

/** After this long of quiet, the buffer is written to the disk. */
const SAVE_DEBOUNCE_MS = 2000;
/** And after this long of further quiet, the project lane commits (src/tex/syncplan.js). */
const SYNC_DEBOUNCE_MS = 15000;

/** TeX points per PDF big point. The two units differ by a factor of 72.27/72. */
const TEX_PT_PER_BP = 72.27 / 72;

const $ = (id) => document.getElementById(id);

/** Editor text and fetch bodies turn into file bytes as UTF-8, newlines intact. */
const toBytes = (text) => new TextEncoder().encode(text);
// This browser's copy of chunk objects, kept between sessions so a boot
// downloads only what changed since this browser last had the branch
// (src/core/objectcache.js). A quarter of what the browser offers this
// origin, at most 2 GiB; without IndexedDB, no cache and boots as before.
const objectStore = idbStore();
const objectCache = objectStore ? new ObjectCache({ store: objectStore }) : null;
if (objectCache && navigator.storage && navigator.storage.estimate) {
  navigator.storage.estimate().then(({ quota }) => {
    if (quota) objectCache.maxBytes = Math.min(2 * 1024 ** 3, Math.floor(quota / 4));
  }, () => { /* the default budget stands */ });
}
// Preamble formats worth bringing back, kept between sessions so a session's
// first compile skips the preamble too (src/tex/preamble.js formatStore).
const formatStore = preambleModule.idbFormatStore();
// And what the tab's engine left of each document's last good compile: its
// PDF while nothing it read has changed, and the files the next one starts
// from (src/tex/busytex-results.js).
try {
  const store = idbResultStore();
  if (store) busytexCompiler.results = new KeptResults(store);
} catch { /* no IndexedDB: a session starts from scratch */ }
// Edits saved and not yet on the branch, kept by this browser so a crashed
// or killed tab can offer them back at the next boot (src/tex/journal.js).
// A hint like the stores above: no IndexedDB is a page without it.
const journalStore = idbJournalStore();
const journal = journalStore ? new EditJournal(journalStore) : null;
// A dump quicker than this is redone rather than kept: bringing one back
// costs a few seconds (a signature over everything it read, its gzip through
// the share, the inflate), and the preamble it spares is most of the dump.
const KEEP_FORMAT_MS = 8000;

const state = {
  host: null, device: null, machine: null, emulator: null, terminal: null,
  governor: null, lease: null, keeper: null, bootFailed: false,
  // Another tab or device holds the branch: who, until when, and the retry (leaseWaitFor()).
  leaseWait: null, leaseRetry: null,
  booted: false, chrootReady: false, chrootChecked: false, provisioned: false,
  files: [], currentFile: null, dirty: false, compiling: false,
  saveTimer: null, syncTimer: null, syncQueue: Promise.resolve(),
  lastResult: null, synctexDoc: null,
  journalScope: null, journaled: new Set(), recoverable: [],
  imagePackages: undefined, imageMeta: null, warmToken: null,
  // The preamble format the machine holds for one job (src/tex/preamble.js),
  // and the preambles a dump or a pass refused, by compiler and text; and the
  // stock formats' uncompressed copies, by compiler (plainBase()).
  preamble: null, preambleRefused: new Set(), baseFormats: new Map(), engines: null, fontconfigReady: false,
  project: null, syncable: false,
  // The last workspace scan (path -> size and mtime), the main document, and
  // whether the editor pane is showing a binary file's preview.
  scan: null, mainDoc: null, previewing: false,
  // The sign-in is over (signedOutNow()): its message, said once.
  signedOut: null,
  // The branch's files shown before the boot (showGlance()), and whether the editor holds one.
  glance: null, glanceShown: false,
  // chktex's last report per file, and whether the machine has chktex at all.
  lint: new Map(), chktex: undefined,
  // The running compile's stop token, a compile asked for while one ran, and
  // the last compile that wrote a PDF (shown when a later one writes none).
  compileToken: null, compileBackend: null, compileAgain: false, lastGood: null,
  // Each document's last compile with a PDF this session, and the document
  // whose PDF the viewer shows: the pane follows the main document (showMainPdf()).
  pdfs: new Map(), shownJob: null,
  // Whether boot has finished, and BusyTeX's background pack load: its
  // pending start and, once started, its promise.
  bootDone: false, busytexTimer: null, busytexPreload: null,
  // The kernel's ring buffer, not yet in the Boot log (captureDmesgOnce()).
  dmesgOwed: false,
  // The distribution's release, as boot read it with the mount (null: none
  // on the disk), for the chroot's first preparation (ensureChroot()).
  release: undefined,
  // A sync is under way, and the page is leaving on purpose (the sync
  // indicator and the unload guard read them).
  syncing: false, leaving: false,
  // Installs this session (the Shell's apk, or apk in the Console) and how
  // many of them a landed machine sync carried; the difference is a disk
  // the branch does not have yet (installOwed()). And the machine sync's
  // upload while it runs, { done, total }, for the status bar.
  installs: 0, installsSynced: 0, upload: null,
  // The same for any terminal command that wrote to the disk outside the
  // project (pip, tlmgr, a file in the home folder): seen on the disk
  // device, since only /project is scanned (terminalWrote()).
  terminalChanges: 0, terminalChangesSynced: 0, terminalUsed: false,
  // An install running in the terminal ({ where, since }), from the Shell's
  // apk saying it started until it says it ended (installStarted()).
  installing: null
};

// The machine's TeX image has no biber. Either compile lane that reaches a
// .bcf runs BusyTeX's biber WASM in a worker instead (src/tex/biber.js); it is
// created on that first need, so its 31 MB of assets are not fetched for
// documents that never ask for a bibliography.
let pageBiber = null;
function biberRunner() {
  return pageBiber ??= new BiberRunner();
}

// --- small comforts -----------------------------------------------------------

// A github.com address in a line -- a GitHub build's run or job -- is a link
// to it. Nothing else is: a line can quote a host's or a document's text, and
// a link to anywhere would be a way to mislead.
const GITHUB_ADDRESS = /https:\/\/github\.com\/[^\s)"'<>]+/g;

/** The console keeps this many lines, the newest. */
const LOG_LINES = 5000;

function log(message, kind = "") {
  const el = $("log");
  const line = document.createElement("div");
  if (kind) line.className = kind;
  const text = String(message);
  let at = 0;
  for (const match of text.matchAll(GITHUB_ADDRESS)) {
    // A sentence's own punctuation after the address stays text.
    const href = match[0].replace(/[.,;:]+$/, "");
    if (match.index > at) line.append(text.slice(at, match.index));
    const link = document.createElement("a");
    link.href = href;
    link.textContent = href;
    link.target = "_blank";
    link.rel = "noopener";
    line.append(link);
    at = match.index + href.length;
  }
  if (at < text.length) line.append(text.slice(at));
  // Followed to the end only by a reader already there: one who scrolled
  // up to read is left where they are.
  const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  el.appendChild(line);
  // A day's session wrote lines without end; the oldest go past LOG_LINES.
  while (el.childElementCount > LOG_LINES) el.firstElementChild.remove();
  if (atEnd) el.scrollTop = el.scrollHeight;
}

function status(text, kind = "idle") {
  const el = $("status");
  el.className = `status ${kind}`;
  el.textContent = text;
}

function enable(ids, on) { for (const id of ids) $(id).disabled = !on; }

/**
 * Where a boot spends its time, one step after another, logged as one line
 * once it is running: the steps a boot change is judged by. A step that
 * runs beside the others (the lease) is noted by itself with `aside`.
 */
function stepTimes() {
  const started = performance.now();
  let last = started;
  const steps = [];
  const seconds = (ms) => (ms / 1000).toFixed(1);
  return {
    mark(label) { const now = performance.now(); steps.push(`${label} ${seconds(now - last)}`); last = now; },
    aside(label, ms) { steps.push(`(${label} ${seconds(ms)})`); },
    line(what) { return `${what} in ${seconds(performance.now() - started)} s: ${steps.join(", ")}`; }
  };
}

// The compiler menu has three shapes: the machine's four Overleaf names, the
// three engines the tab can run for WASM (BusyTeX's pdfLaTeX, XeLaTeX and
// LuaLaTeX), and GitHub's three.
// They are separate settings, so switching engines does not overwrite the
// other lane's choice.
const MACHINE_COMPILERS = Object.keys(COMPILERS).map((value) => ({
  value,
  label: { pdflatex: "pdfLaTeX", latex: "LaTeX (DVI)", xelatex: "XeLaTeX", lualatex: "LuaLaTeX" }[value] || value
}));
const WASM_COMPILERS = [
  { value: "pdflatex", label: "pdfLaTeX (BusyTeX)" },
  { value: "xelatex", label: "XeLaTeX (BusyTeX)" },
  { value: "lualatex", label: "LuaLaTeX (BusyTeX)" }
];
// GitHub's runner has the whole of TeX Live 2026 natively (src/tex/actions.js).
const GITHUB_COMPILERS = [
  { value: "pdflatex", label: "pdfLaTeX (GitHub)" },
  { value: "xelatex", label: "XeLaTeX (GitHub)" },
  { value: "lualatex", label: "LuaLaTeX (GitHub)" }
];
const compilerChoices = (kind) => kind === "wasm" ? WASM_COMPILERS : kind === "github" ? GITHUB_COMPILERS : MACHINE_COMPILERS;
const compilerKey = (kind) => kind === "wasm" ? "tex.compilerWasm" : kind === "github" ? "tex.compilerGithub" : "tex.compiler";
let compilerLane = null;

function storedCompiler(kind) {
  const fallback = kind === "machine" ? DEFAULT_COMPILER : "pdflatex";
  try {
    const value = localStorage.getItem(compilerKey(kind));
    return compilerChoices(kind).some((choice) => choice.value === value) ? value : fallback;
  } catch {
    return fallback;
  }
}

/** Rebuild the menu for one lane, keeping its own remembered choice. */
function showCompiler(kind) {
  const select = $("compiler");
  const choices = compilerChoices(kind);
  // A project opened from its URL has one compiler, whichever engine runs
  // it (the record's, else the first lane's): with each lane's own memory,
  // GitHub ran XeLaTeX where the tab ran pdfLaTeX for the same project.
  if (state.projectSettings && !state.projectSettings.compiler && compilerLane) state.projectSettings.compiler = select.value;
  const own = state.projectSettings && choices.some((choice) => choice.value === state.projectSettings.compiler) ? state.projectSettings.compiler : null;
  const value = own ?? (compilerLane === kind && choices.some((choice) => choice.value === select.value)
    ? select.value
    : storedCompiler(kind));
  select.replaceChildren(...choices.map(({ value, label }) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    return option;
  }));
  select.value = value;
  // The machine probe knows which of its four engines exist; rebuilding the
  // menu for a lane must not forget that and re-enable a missing one.
  if (kind === "machine" && state.engines) {
    for (const option of select.options) {
      option.disabled = !state.engines.has(option.value);
      option.title = option.disabled ? `${option.value} is not installed on this machine` : "";
    }
    if (select.selectedOptions[0]?.disabled) select.value = DEFAULT_COMPILER;
  }
  compilerLane = kind;
}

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
  const savedEngine = localStorage.getItem("tex.engineKind");
  if (savedEngine === "wasm") $("engineKind").value = "wasm";
  // The editor page (the classic one stays as it was) starts a browser that
  // has not chosen on the tab's engine: it needs no machine and no setup on
  // any host, so projects open at once. The machine is one choice away.
  if (savedEngine === null && document.getElementById("opening")) $("engineKind").value = "wasm";
  // GitHub is offered only once the host is known to be GitHub (githubEngineOption()).
  if (savedEngine === "github") state.wantGithubEngine = true;
} catch { /* storage may be unavailable */ }

// The compiler is a setting, persisted the way the branch is, and read fresh
// at every compile -- the way Overleaf stores one per project and falls back
// to the default for anything outside its safe list.
$("compiler").addEventListener("change", () => {
  const value = $("compiler").value;
  try { localStorage.setItem(compilerKey(engineKind()), value); } catch { /* ignore */ }
  if (state.projectSettings) state.projectSettings.compiler = value;
  const label = $("compiler").selectedOptions[0].textContent;
  log(`compiler set to ${label}; the next compile uses it`);
  status(`Compiler: ${label}.`, "idle");
  preloadBusytex();
});

// Where the compile runs, per browser like the compiler: the machine's own
// LaTeX over the guest, or a WASM engine in this tab. WASM is BusyTeX, TeX
// Live 2026 like the machine, its driver chosen by the compiler menu:
// pdfTeX (microtype expansion included) or XeTeX. XeLaTeX ran on Tectonic
// until a side-by-side measurement (src/tex/busytex.js): faster, but its
// \XeTeXglyphname traps the engine and its packages were other releases.
// The menu is rebuilt per lane so neither choice overwrites the other.
function engineKind() {
  const value = $("engineKind").value;
  return value === "wasm" || value === "github" ? value : "machine";
}

/**
 * The third place a compile can run, GitHub's runner (src/tex/actions.js),
 * offered when the project's host is GitHub. The option is made here, not
 * in the pages' markup, so a host without Actions never shows it and
 * tex.html stays as it is.
 */
function githubEngineOption() {
  const select = $("engineKind");
  let option = [...select.options].find((o) => o.value === "github");
  const offered = !!state.host && supportsActions(state.host);
  if (offered && !option) {
    option = document.createElement("option");
    option.value = "github";
    option.textContent = "GitHub (Actions)";
    // First on the editor page (GitHub, this tab, the machine); the classic page keeps its order.
    if (document.getElementById("opening")) select.prepend(option); else select.append(option);
    if (state.wantGithubEngine) select.value = "github";
  } else if (!offered && option) {
    if (select.value === "github") select.value = "machine";
    option.remove();
  }
}

function applyEngineKind() {
  if (!state.booted && !state.branchSession) return;
  githubEngineOption();
  const kind = engineKind();
  showCompiler(kind);
  $("compiler").disabled = false;
  $("compiler").title = {
    wasm: "pdfLaTeX and XeLaTeX run BusyTeX, which downloads about 340 MB the first time it is chosen (later sessions read it from the browser's cache). DVI and LuaLaTeX are machine-only for now.",
    github: "Compiles on GitHub's runner with the whole of TeX Live 2026 (latexmk, biber, LuaLaTeX). The edits go to the branch first; a build takes about a minute and a half, and a private repository spends Actions minutes.",
    machine: "The engine the compile runs, under the names Overleaf offers. LaTeX writes a DVI (turned into a PDF when the machine can); XeLaTeX and LuaLaTeX are greyed out when this machine does not carry them."
  }[kind];
}

/**
 * BusyTeX's progress while its packs load. The load is shared by whoever
 * starts it -- the background preload or a compile -- and only the first
 * caller's handler sees it, so both pass this one: the console always hears,
 * and the compile line only while a compile is waiting on it.
 */
function busytexAssetStep(e) {
  // Where BusyTeX came from, and whether this browser keeps it (src/tex/busytex-cache.js).
  if (e.type === "ready") { log(e.summary, e.load.persisted === false ? "warn" : "ok"); return; }
  const mb = (bytes) => `${(bytes / 1048576).toFixed(0)} MB`;
  if (state.compiling) $("compilestate").textContent = `BusyTeX ${e.percent}%.`;
  log(`BusyTeX assets: ${e.percent}% (${mb(e.loaded)} of ${mb(e.total)})`);
}

/**
 * Load BusyTeX's packs before the first compile asks for them, when this tab
 * is set to compile with it. The first time that is about 340 MB from the
 * app's origin; later sessions read the packs back from the IndexedDB cache
 * their loaders keep, which still takes seconds and the memory they occupy.
 * Either way it used to sit inside the first compile. Started only after
 * boot, so it never competes with the image's prefetch, and only for a WASM
 * choice -- pdfLaTeX and XeLaTeX share the packs: nobody on the machine lane
 * pays for it. The choice is read again after a short wait, so a passing
 * switch of the menu starts nothing. A failure here is only a warning -- the
 * compile loads again and reports properly.
 */
function preloadBusytex() {
  clearTimeout(state.busytexTimer);
  state.busytexTimer = setTimeout(startBusytexPreload, 2000);
}

function startBusytexPreload() {
  if (!(state.bootDone || state.branchSession) || state.busytexPreload || state.compiling || busytexCompiler.started) return;
  if (engineKind() !== "wasm" || !driverFor($("compiler").value)) return;
  const started = Date.now();
  log("loading BusyTeX's packs in the background, so the first compile does not wait for them");
  state.busytexPreload = busytexCompiler.load(busytexAssetStep).then(
    () => log(`BusyTeX's packs are loaded (${((Date.now() - started) / 1000).toFixed(1)} s)`, "ok"),
    (err) => {
      state.busytexPreload = null;
      if (!err.cancelled) log(`BusyTeX's packs did not load in the background: ${err.message}`, "warn");
    }
  );
}

// Files the tab's engine fetches while it runs (src/tex/remote.js): the
// service worker beside the compile worker answers from the TeX Live mirror.
// Registered as the page loads, so it is active before a compile makes the
// worker -- a worker made earlier is never its, and the worker's wrapper
// then leaves the endpoint out. What it fetched is said during a compile in
// the tab (another tab's fetches reach this channel too).
registerRemote().then((endpoint) => { busytexCompiler.remoteEndpoint = endpoint; });
try {
  new BroadcastChannel(REMOTE_CHANNEL).onmessage = ({ data }) => {
    if (!state.compiling || !data || !data.file) return;
    // A failed fetch is not an answer to keep: the next compile asks again.
    if (data.error && state.tabTree) state.tabTree.incomplete = true;
    if (data.error) log(`the tab's engine could not fetch ${data.file} while compiling: ${data.error}`, "warn");
    else log(`the tab's engine fetched ${data.file} while compiling (${data.pkg}, ` +
      `${data.how === "copy" ? "from this browser's copy" : "unpacked"}, ${data.ms} ms)`);
  };
} catch { /* no BroadcastChannel: nothing is said */ }

$("engineKind").addEventListener("change", () => {
  // The offer of the tab's engine is answered, whichever way (offerTab()).
  showTabOffer(false);
  try { localStorage.setItem("tex.engineKind", engineKind()); } catch { /* ignore */ }
  applyEngineKind();
  preloadBusytex();
  state.wantGithubEngine = engineKind() === "github";
  // A running machine Compile no longer needs is offered a stop (stopMachine()).
  showStopMachine();
  if (engineKind() === "machine") hideMachineBar();
  else offerMachineStop();
  // Another engine compiles on the machine or reads the project from its disk.
  if (branchMode() && engineKind() === "machine") needMachine("the machine's compiler").catch(report);
  if (engineKind() === "wasm") {
    log("engine set to WASM: pdfLaTeX and XeLaTeX run BusyTeX in this tab; the machine's compilers are not used");
  } else if (engineKind() === "github") {
    log("engine set to GitHub: a compile syncs the edits to the branch, and GitHub's runner compiles the branch " +
        "with TeX Live 2026 (about a minute and a half a build); the PDF comes back to this tab");
  } else {
    log(`engine set to the machine: compiles run ${$("compiler").value} inside the guest`);
  }
  status(`Engine: ${$("engineKind").selectedOptions[0].textContent}.`, "idle");
});

function authStores() {
  const out = {};
  try { out.session = sessionStorage; } catch { /* unavailable */ }
  try { out.local = localStorage; } catch { /* unavailable */ }
  return out;
}
// This tab's part in sharing a renewed sign-in with the site's other tabs
// (src/host/session.js): kept for the page's life, since a tab that never
// renews is the one that must keep another tab's new pair.
const authPeers = signinPeers({ stores: authStores(), readAuth, writeAuth });

/**
 * A GitHub App sign-in's token expires after 8 hours, and an editor can be
 * open longer: the host renews it (src/host/adapter.js) through the relay,
 * under one lock for every tab of the site (src/host/session.js). Only for
 * the token the page was opened with; a token typed into the form does not
 * expire.
 */
function tokenRenewal(token) {
  const auth = state.authRecord;
  if (!auth || !auth.refresh || auth.token !== token) return {};
  const stores = authStores();
  return {
    expiresAt: auth.expiresAt,
    renew: async (current) => {
      let next;
      try {
        next = await githubAppRenewer({ signin: await loadSignin(), stores, readAuth, writeAuth, peers: authPeers })(current);
      } catch (err) {
        // The stored sign-in as it stood when this gave up on it: the one to
        // remove before signing in again (leaveForSignin()).
        if (err && err.signedOut) signedOutNow(err.message, readAuth(stores));
        throw err;
      }
      log("renewed the GitHub sign-in (its token lasts 8 hours)");
      return next;
    }
  };
}

/**
 * Where to sign in again: the projects page's sign-in card, told the
 * sign-in ended, and the address to come back to (taken there only when it
 * is the editor's, src/tex/projects.js editorReturn()). A new project's
 * `seed` is not carried: its files were written when it opened. The
 * projects page's development seam (`?api=`, taken only on this computer)
 * goes with it, so a local run signs in where it was signed in before.
 */
function signinAgainUrl() {
  const here = new URLSearchParams(location.search);
  const back = new URLSearchParams(here);
  back.delete("seed");
  const rest = back.toString();
  const query = new URLSearchParams({ signin: "again", return: location.pathname + (rest ? `?${rest}` : "") });
  // "Keep me signed in" as it was, for the card's tick.
  if (deadSignin && deadSignin.remember) query.set("keep", "1");
  if (here.get("api")) query.set("api", here.get("api"));
  return `./projects.html?${query}`;
}

/**
 * To the projects page to sign in again, the dead sign-in removed first:
 * the projects page removes nothing on a link's word (?signin=again), and
 * left in place, a revoked sign-in whose token had not yet expired sent the
 * page back here to fail again. Removed only while it is still the one this
 * tab gave up on: another tab that renewed meanwhile left a good one, which
 * the projects page then takes straight back to this project.
 */
let deadSignin = null;
function leaveForSignin() {
  const stores = authStores();
  const now = readAuth(stores);
  if (now && deadSignin && now.token === deadSignin.token && now.refresh === deadSignin.refresh) clearAuth(stores);
  location.assign(signinAgainUrl());
}

/**
 * The sign-in is over (a refresh token refused, past its six months, or
 * gone from this browser): no request will work until it is made again. It
 * was said as a failed request, every time one was tried, and the opening
 * screen offered the token form with the dead token in it. Now it is said
 * once, in a bar above the editor with the way to sign in again, and the
 * editor page's opening screen turns into that ("rrd-signed-out"). Edits
 * keep going to this browser's journal meanwhile and are offered back when
 * the project opens again.
 */
function signedOutNow(message, held = null) {
  if (state.signedOut) return;
  state.signedOut = message;
  deadSignin = held;
  document.documentElement.dataset.signedOut = "1";
  log(message, "warn");
  let bar = document.getElementById("signinbar");
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "signinbar";
    bar.setAttribute("role", "alert");
    bar.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:6px 10px;font-size:12.5px;" +
      "background:var(--warn-soft);color:var(--warn);border-bottom:1px solid var(--rule-soft)";
    const span = document.createElement("span");
    span.id = "signinText";
    span.style.cssText = "flex:1;min-width:12em";
    const button = document.createElement("button");
    button.id = "signinAgainBar";
    button.type = "button";
    button.className = "btn";
    button.textContent = "Sign in again";
    button.title = "Sign in on the projects page, then come back to this project";
    button.addEventListener("click", leaveForSignin);
    bar.append(span, button);
    $("editorpane").insertBefore(bar, $("recoverbar"));
  }
  document.getElementById("signinText").textContent =
    `${message} Nothing reaches the branch until then; your edits are kept in this browser.`;
  document.dispatchEvent(new CustomEvent("rrd-signed-out", { detail: { message, go: leaveForSignin } }));
}

async function connectRepository() {
  const token = $("token").value.trim();
  const [owner, repo] = $("repo").value.trim().split("/");
  const kind = $("hostKind").value;
  if (!token || !owner || !repo) {
    status("Enter a token and owner/repo.", "bad");
    return false;
  }

  state.governor = new Governor({ ratePerMin: 150, concurrency: 8 });

  try {
    state.host = createHost(kind, { token, owner, repo, governor: state.governor, ...tokenRenewal(token) });
    const info = await state.host.validate();
    if (!info.canWrite) {
      throw new Error(`the token cannot write to ${owner}/${repo}` + (state.authRecord && state.authRecord.app
        ? " (TeXBranch reaches only the repositories it is installed on: add this one from the projects page)" : ""));
    }
    state.login = info.login;
    state.myName = info.name || "";
    // Who can read the repository, from the answer validate() already
    // read: editor.html shows it beside the title (editor-shell.js), since
    // a public repository shows every project, its PDFs and its comments.
    document.documentElement.dataset.repoVisibility = info.visibility || (info.private ? "private" : "public");
    status(`Connected as ${info.login}.`, "ok");
    try {
      localStorage.setItem("machine.repo", `${owner}/${repo}`);
      localStorage.setItem("machine.hostKind", kind);
    } catch { /* ignore */ }
    enable(["boot"], true);
    return true;
  } catch (err) {
    status(err.message, "bad");
    return false;
  }
}

$("connect").addEventListener("click", connectRepository);

/**
 * Opened from the projects page (app/projects.html): the URL names the
 * project -- `?host=github&repo=owner/repo&branch=x` -- and the sign-in that
 * page kept (src/tex/projects.js readAuth; never in the URL) carries the
 * token, so the page connects and boots with nothing to type. A URL whose
 * host has no sign-in fills the form and waits for a token.
 */
async function openFromUrl() {
  const params = new URLSearchParams(location.search);
  const branch = params.get("branch");
  if (!branch) return;
  let auth = null;
  try { auth = readAuth({ session: sessionStorage, local: localStorage }); } catch { /* no storage */ }
  // Kept for connectRepository(): a GitHub App sign-in's token is renewed there.
  state.authRecord = auth;
  const kind = params.get("host") || (auth && auth.kind) || $("hostKind").value;
  const repo = params.get("repo") || (auth && auth.repo) || "";
  // Where this project was last compiled (src/tex/meta.js, the projects
  // page puts it in the URL): ahead of this browser's choice, and before
  // the open decides whether the machine boots. `saved` is what the record
  // holds, so a compile with anything else writes it (keepSettings()).
  const engine = ENGINES.includes(params.get("engine")) ? params.get("engine") : null;
  const compiler = PROJECT_COMPILERS.includes(params.get("compiler")) ? params.get("compiler") : null;
  const main = mainName(params.get("main"));
  state.projectSettings = { branch, compiler, saved: { engine, compiler, main } };
  if (engine === "github") state.wantGithubEngine = true;
  else if (engine) { state.wantGithubEngine = false; $("engineKind").value = engine; }
  $("hostKind").value = kind;
  $("repo").value = repo;
  $("branch").value = branch;
  // The record's main document, ahead of this browser's (resolveMain() reads it from here).
  if (state.projectSettings.saved.main) {
    try { localStorage.setItem(mainKey(), state.projectSettings.saved.main); } catch { /* ignore */ }
  }
  if (!auth || auth.kind !== kind) {
    status(`Enter a token for ${repo}, then Connect and Boot to open ${branch}.`, "idle");
    return;
  }
  $("token").value = auth.token;
  status(`Opening ${branch}…`, "idle");
  if (await connectRepository()) {
    if (await openWithoutMachine(branch)) return;
    // The branch's files on screen while the machine boots behind them.
    showGlance(branch).catch((err) => log(`could not show ${branch}'s files before the boot: ${err.message}`, "warn"));
    $("boot").click();
  }
}

/**
 * A project compiled on GitHub or in the tab opens without its machine:
 * the editor works on the branch's files, and the machine starts when
 * something needs it (openBranchSession()). The tab's engine needs no
 * GitHub, so that is any host's. False when the engine is the machine's,
 * for the caller to boot; true when it opened, or when it could not and
 * booted the machine itself.
 */
async function openWithoutMachine(branch) {
  if (!((state.wantGithubEngine && supportsActions(state.host)) || engineKind() === "wasm")) return false;
  let seen = null;
  try {
    let saved = null;
    try { saved = localStorage.getItem(mainKey()); } catch { /* ignore */ }
    seen = await glance(state.host, branch, { saved });
    // A new project: its branch is made of its first files, with no
    // machine (createProjectBranch()); the machine is made on it when
    // something needs one.
    if (!seen && !(await state.host.resolveRef(branch))) seen = await createProjectBranch(branch);
  } catch (err) {
    log(`could not read or make ${branch}'s files: ${err.message}; booting its machine`, "warn");
  }
  if (seen) {
    try {
      await openBranchSession(seen);
      return true;
    } catch (err) {
      log(`could not open ${branch} without its machine (${err.message}); booting it`, "warn");
      state.branchSession = null;
    }
  }
  if (seen) presentGlance(seen).catch(() => {});
  $("boot").click();
  return true;
}

// --- before the machine is up ----------------------------------------------------

/**
 * The branch's project/ and its last GitHub build's PDF, shown read-only
 * while the boot runs (src/tex/glance.js). The boot is not changed by it:
 * once the machine is up, the file being shown reopens from the disk,
 * editable, and the files and the PDF are the machine's.
 */
async function showGlance(branch) {
  let saved = null;
  try { saved = localStorage.getItem(mainKey()); } catch { /* ignore */ }
  const started = performance.now();
  const seen = await glance(state.host, branch, { saved });
  return presentGlance(seen, started);
}

async function presentGlance(seen, started = performance.now()) {
  const branch = seen && seen.branch;
  // Each way the glance does not show says so, with how long it had taken:
  // on github.com it once showed nothing, and the console did not say why.
  const took = () => `${((performance.now() - started) / 1000).toFixed(1)} s`;
  if (!seen) { log(`nothing of the branch to show before the boot (${took()})`); return; }
  if (state.booted) { log(`the machine was up before ${branch}'s files were read from the branch (${took()}); nothing shown before it`); return; }
  state.glance = seen;
  state.files = seen.files;
  state.mainDoc = seen.main;
  renderMainSelect();
  renderTree();
  // The PDF is fetched while the main document opens, not after it.
  const lastBuild = seen.pdf().catch((err) => { log(`the last GitHub build's PDF did not load (${err.message})`, "warn"); return null; });
  await glanceOpen(seen.main ?? seen.files.find((f) => /\.tex$/i.test(f)) ?? seen.files[0]);
  if (state.booted) { log(`the machine was up before ${branch}'s main document was read (${took()}); nothing shown before it`); return; }
  log(`showing ${branch}'s ${seen.files.length} project file${seen.files.length === 1 ? "" : "s"} ` +
      `from the branch (${((performance.now() - started) / 1000).toFixed(1)} s); editing turns on when the machine is up`, "ok");
  status("Showing the branch's files while the machine starts; editing turns on when it is up.", "idle");
  // The editor page's opening screen steps aside for them.
  document.documentElement.dataset.glance = "shown";
  try {
    const last = await lastBuild;
    if (!last) { log(`no GitHub build of ${seen.main || "the main document"} to show (${took()})`); return; }
    if (state.booted || state.lastResult) { log(`the machine was up before the last GitHub build's PDF was read (${took()})`); return; }
    await showPdf(last.pdf);
    if (state.booted && state.lastResult) return;
    log(`showing the last GitHub build's PDF${last.current ? "" : " (of an earlier version)"} while the machine starts`);
    pdfNotice(`The last GitHub build's PDF${last.current ? "" : ", from an earlier version of the files"}. ` +
      "Compile works once the machine is up.");
  } catch (err) {
    log(`the last GitHub build's PDF did not load (${err.message})`, "warn");
  }
}

/** A file of the glance, in the editor read-only (a figure in the preview). */
async function glanceOpen(name) {
  if (!name || !state.glance) return false;
  const seq = ++openSeq;
  const bytes = await state.glance.read(name);
  if (seq !== openSeq || state.booted) return false;
  // Its read-only state must not be kept as the file's (openFile()'s buffers).
  state.glanceShown = true;
  state.currentFile = name;
  state.dirty = false;
  $("savestate").textContent = name;
  if (isBinary(name, bytes)) {
    if (!await showPreview(name, bytes)) return false;
  } else {
    hidePreview();
    view.setState(EditorState.create({
      doc: new TextDecoder().decode(bytes),
      extensions: [editorExtensions, EditorState.readOnly.of(true)]
    }));
    reconfigureEditor();
  }
  renderTree();
  renderOutline();
  return true;
}

// --- without the machine: a session on the branch --------------------------------

/**
 * A project whose compiles run on GitHub needs its machine for nothing a
 * session usually does: the files are on the branch (the project lane), the
 * edits go back there, and GitHub's runner compiles the branch
 * (src/tex/actions.js). Booting the machine anyway cost every open 2-3 s
 * locally, 8-10 s for a first boot and about 21 s on the static site, and a
 * gigabyte of the tab's memory. So with the GitHub engine chosen, an
 * existing machine's branch opens as a branch session: the editor works on
 * the branch's project/ (src/tex/glance.js reads it), a save goes to this
 * browser's journal and to the session's copy of the files, and the project
 * lane commits them as it does after a save to the disk (pushProject()),
 * under the same lease a machine holds, so a second tab waits as before.
 *
 * The machine starts when something needs it (needMachine()): the terminal,
 * a compile on the machine or in the tab, Clean there, a word count, a
 * restore from history, Install TeX. The session's edits go to the branch
 * first; the boot's pull then writes them onto the disk as edits made on
 * the branch, which it already handles (src/tex/project.js pull()), and the
 * page carries on as a machine's.
 *
 * A new project still boots: its branch has no machine yet, and a branch
 * with project/ and no manifest is one boot refuses (peekManifest()).
 */
const branchMode = () => !!state.branchSession && !state.booted;

/** The branch this tab edits, with or without its machine. */
function currentBranch() {
  if (state.machine) return state.machine.branch;
  return state.branchSession ? state.branchSession.branch : null;
}

async function openBranchSession(seen, { open = null, carry = {} } = {}) {
  const branch = seen.branch;
  const session = { branch, glance: seen, edits: new Map(), files: new Set(seen.files) };
  state.branchSession = session;
  // `carry`: what a stopped machine had seen of the branch (stopMachine()),
  // so the first check after it does not read the branch again for nothing.
  state.project = { index: new Map(seen.ids), dirty: new DirtyPaths(), note: null, known: true, recorded: null, ...carry };
  state.syncable = false;
  state.files = seen.files.slice();
  state.mainDoc = seen.main;
  state.journalScope = journalScope();
  state.journaled = new Set();
  // No lease. A session writes the project lane alone, and every save
  // checks the branch's copy of each file it sends (project.js commit()'s
  // `check`): another tab or device saving other files saves too, and one
  // that changed the same file is asked about (the conflict bar) rather than
  // overwritten. The lease is the machine's, whose disk cannot be merged; the
  // boot takes it when the machine starts (needMachine()). It used to be
  // taken here too: eight requests at every open, a commit on <branch>-lease
  // every four minutes, and one editor at a time.
  state.lease = null;
  state.syncable = true;
  enable(["sync", "compile", "cleanCompile", "addFiles", "uploadFiles", "newFile", "mainDoc", "engineKind", "compiler",
    "autoCompile", "onlyChapter", "wordCount", "history", "zipProject", "switch"], true);
  applyEngineKind();
  await offerJournal();
  $("termInput").disabled = false;
  termPlaceholder();
  renderMainSelect();
  renderTree();
  await openFile((open && session.files.has(open) ? open : null) ?? seen.main ?? seen.files.find((f) => /\.tex$/i.test(f)) ?? seen.files[0]);
  const compiles =engineKind() === "wasm" ? "this tab compiles them (BusyTeX)" : "GitHub compiles them";
  log(`opened ${branch} without its machine: the editor works on the branch's ${seen.files.length} project ` +
      "file" + (seen.files.length === 1 ? "" : "s") + `, ${compiles}, and the machine starts when something ` +
      "needs it (the terminal, the machine's own compiler)", "ok");
  status(state.leaseWait ? `${branch} is open elsewhere; this tab is not saving to the branch yet.`
    : `Editing ${branch} on the branch; ${compiles.replace(/ them/, " it")}.`, state.leaseWait ? "warn" : "ok");
  // The tab's packs load behind the editor, as after a boot.
  preloadBusytex();
  document.documentElement.dataset.glance = "shown";
  presentPdf(seen).catch(() => {});
  setMachineState("off");
}

/**
 * Whether the machine runs, for the page to say so: "off" in a session
 * without it, "starting" while a boot runs, "on" after. Published as
 * data-machine on the root element (the editor page's rail draws it), and
 * what only the machine does says so while it is off: the terminal offers
 * to start it, the boot log says none has run, chktex is greyed with why.
 */
function setMachineState(value) {
  document.documentElement.dataset.machine = value;
  const off = value === "off";
  let start = document.getElementById("startMachine");
  if (!start && off) {
    start = document.createElement("button");
    start.id = "startMachine";
    start.type = "button";
    start.className = "btn";
    start.textContent = "Start the machine";
    start.title = "Boot this project's machine (about 10 to 20 s): the terminal, the machine's own compiler and chktex run there";
    start.style.cssText = "margin-left:8px;flex:none";
    start.addEventListener("click", () => { needMachine("you started it").catch(report); });
    $("termInput").insertAdjacentElement("afterend", start);
  }
  if (start) start.hidden = !off;
  if (!document.getElementById("stopMachine")) {
    const stop = document.createElement("button");
    stop.id = "stopMachine";
    stop.type = "button";
    stop.className = "btn";
    stop.textContent = "Stop the machine";
    stop.title = "Sync the machine's disk to the branch, then carry on without it: Compile runs where the engine says, " +
      "this tab gets back about a gigabyte of memory, and the project's lease is free. A command here starts it again.";
    stop.style.cssText = "margin-left:8px;flex:none";
    stop.hidden = true;
    stop.addEventListener("click", () => { stopMachine().catch(report); });
    (document.getElementById("startMachine") || $("termInput")).insertAdjacentElement("afterend", stop);
  }
  showStopMachine();
  showInternet();
  shellNotice();
  if (off) hideMachineBar();
  const bootlog = $("bootlog");
  if (off && !bootlog.textContent) {
    bootlog.textContent = "The machine has not started in this session. It starts when something needs it: " +
      "the terminal, or the machine's own compiler.";
    bootlog.dataset.placeholder = "1";
  }
  $("lint").title = off ? "Needs the machine: chktex runs there. Start it from the terminal." : "";
  termPlaceholder();
}

/**
 * A new project's branch, made of its first files and no machine: the seed
 * the projects page left (a template or a .zip; src/tex/seed.js), or the
 * starter. One project commit makes the branch; the session is built from
 * what it committed rather than read back, since GitHub's reads lag its
 * writes. It used to be the machine's first sync that made the branch, so
 * every new project booted.
 */
async function createProjectBranch(branch) {
  const id = new URLSearchParams(location.search).get("seed");
  let seed = null;
  if (id) {
    try { seed = await takeSeed(idbSeedStore(), id, branch); } catch (err) { log(`the new project's files could not be read: ${err.message}`, "warn"); }
  }
  const files = (seed ? seed.files : [{ path: "main.tex", bytes: toBytes(STARTER) }])
    .filter((file) => projectModule.isTreePath(file.path) && !projectModule.isBuildOutput(file.path));
  for (const { path } of files) texFiles.safePath(path);
  const made = await projectModule.commit(state.host, {
    branch, writes: files, index: new Map(), message: "project: a new project"
  });
  const main = seed && seed.main && files.some((file) => file.path === seed.main) ? seed.main : null;
  if (main) { try { localStorage.setItem(mainKey(), main); } catch { /* ignore */ } }
  if (seed) await dropSeed(idbSeedStore(), id).catch(() => {});
  log(`made ${branch} with its ${files.length} file${files.length === 1 ? "" : "s"} and no machine; ` +
      "the machine is made on it when something needs one", "ok");
  const bytes = new Map(files.map((file) => [file.path, file.bytes]));
  const paths = [...bytes.keys()].sort();
  const documents = new Set(paths.filter((path) => /\.tex$/i.test(path) && isDocument(new TextDecoder().decode(bytes.get(path)))));
  return {
    branch, head: made.commit, machine: false, files: paths, ids: made.index,
    main: main ?? chooseMain({ files: paths, saved: null, documents }),
    read: async (path) => {
      if (!bytes.has(path)) throw new Error(`${path} is not in ${branch}'s project files`);
      return bytes.get(path);
    },
    pdf: async () => null
  };
}

/** The last GitHub build's PDF, on screen until a compile shows another. */
async function presentPdf(seen) {
  const last = await seen.pdf();
  if (!last || state.lastResult) return;
  await showPdf(last.pdf);
  if (seen.main) state.shownJob = jobOf(seen.main);
  log(`showing the last GitHub build's PDF${last.current ? "" : " (of an earlier version)"}`);
  pdfNotice(`The last GitHub build's PDF${last.current ? "" : ", from an earlier version of the files"}.`);
}

/** A file of the session: as edited here, or the branch's. */
function sessionRead(session, path) {
  if (session.edits.has(path)) return Promise.resolve(session.edits.get(path));
  if (!session.files.has(path)) return Promise.reject(new Error(`${path} is not in the project`));
  return session.glance.read(path);
}

async function branchOpen(name) {
  const session = state.branchSession;
  const seq = ++openSeq;
  if (state.dirty) await saveNow();
  const bytes = await sessionRead(session, name);
  if (seq !== openSeq || !branchMode()) return false;
  // Typed while the read was out: the file being left's, written before its
  // state is put away (as openFile() does), or the swap below drops it.
  if (state.dirty) await saveNow();
  if (seq !== openSeq || !branchMode()) return false;
  const fromGlance = state.glanceShown;
  state.glanceShown = false;
  if (state.currentFile && !state.previewing && !fromGlance) buffers.put(state.currentFile, view.state);
  if (isBinary(name, bytes)) {
    state.currentFile = name;
    state.dirty = false;
    $("savestate").textContent = `${name} (preview)`;
    if (!await showPreview(name, bytes)) return false;
  } else {
    const text = new TextDecoder().decode(bytes);
    hidePreview();
    view.setState(buffers.take(name, text) ?? EditorState.create({ doc: text, extensions: editorExtensions }));
    reconfigureEditor();
    state.currentFile = name;
    state.dirty = false;
    $("savestate").textContent = name;
    applyDiagnostics();
  }
  renderTree();
  renderOutline();
  termPlaceholder();
  return true;
}

// The file operations' disk, in a branch session: the session's copy.
async function diskApply({ writes = [], removes = [] }) {
  if (!branchMode()) return texFiles.apply(guestRun, state.emulator, { writes, removes });
  const session = state.branchSession;
  for (const { path, bytes } of writes) { session.edits.set(path, bytes); session.files.add(path); }
  for (const path of removes) { session.edits.delete(path); session.files.delete(path); }
  announceChanged(writes.map(({ path }) => path));
}

/**
 * Files whose content is new, for the editor page's figures in Visual mode
 * ("rrd-changed"): "rrd-files" names the files there are, and a figure
 * replaced under its own name showed its old picture until a reload.
 */
function announceChanged(paths) {
  if (paths.length) document.dispatchEvent(new CustomEvent("rrd-changed", { detail: { paths } }));
}

/**
 * The documents whose labels `job` reads (\Sref, \Mref; src/tex/xref.js
 * plan()), for an engine that keeps no xref files: GitHub's runner and
 * BusyTeX compile each first and make the file from its .aux. Read from the
 * project's root .tex files, only when there are two or more of them.
 */
async function xrefPlanFor(job) {
  const roots = state.files.filter((path) => !path.includes("/") && /\.tex$/i.test(path) && !path.startsWith("xref-"));
  if (roots.length < 2 || job.includes("/")) return [];
  const decoder = new TextDecoder();
  const sources = [...await diskReadMany(roots)].map(([path, bytes]) =>
    ({ name: path.replace(/\.tex$/i, ""), text: decoder.decode(bytes) }));
  return xrefPlan(sources, job);
}

/**
 * A project remembers the engine and compiler it was last compiled with,
 * in the projects record (src/tex/meta.js), so it opens that way on any
 * device, and in this page's URL, so a reload does too. Written when a
 * compile runs with anything else, in the background, one write at a
 * time: a failure leaves this browser's choice, and says so.
 */
let settingsWrite = Promise.resolve();
function keepSettings(compiler) {
  const project = state.projectSettings;
  if (!project || !state.host) return;
  const settings = { engine: engineKind(), compiler, main: mainName(state.mainDoc) };
  if (settings.engine === project.saved.engine && settings.compiler === project.saved.compiler &&
      settings.main === project.saved.main) return;
  project.saved = settings;
  try {
    const url = new URL(location.href);
    url.searchParams.set("engine", settings.engine);
    url.searchParams.set("compiler", settings.compiler);
    if (settings.main) url.searchParams.set("main", settings.main);
    // window's: `history` here is CodeMirror's undo extension.
    window.history.replaceState(window.history.state, "", url);
  } catch { /* the URL stays */ }
  const host = state.host;
  settingsWrite = settingsWrite.then(() => updateMeta(host, (meta) => setSettings(meta, project.branch, settings),
    { message: `projects: ${project.branch} compiles ${settings.main || "its main document"} with ${settings.engine}, ${settings.compiler}` }))
    .then(() => log(`${project.branch} now opens with this engine, ${settings.compiler}` +
        `${settings.main ? ` and ${settings.main} as its main document` : ""}, on any device`),
      (err) => log(`could not keep ${project.branch}'s engine and compiler in the projects record: ${err.message}`, "warn"));
}

async function diskReadMany(paths) {
  if (!branchMode()) return texFiles.readMany(guestRun, state.emulator, paths);
  const out = new Map();
  for (const path of paths) {
    try { out.set(path, await sessionRead(state.branchSession, path)); } catch { /* left out, as tar leaves out */ }
  }
  return out;
}

async function diskCreate(path) {
  if (!branchMode()) return texFiles.create(guestRun, { path });
  return diskApply({ writes: [{ path, bytes: new Uint8Array() }] });
}

async function diskRename(from, to) {
  if (!branchMode()) return texFiles.rename(guestRun, { from, to });
  const session = state.branchSession;
  const moves = renames([...session.files], from, to);
  for (const [a, b] of moves) {
    const bytes = await sessionRead(session, a);
    session.edits.delete(a);
    session.files.delete(a);
    session.edits.set(b, bytes);
    session.files.add(b);
  }
}

async function diskRemove(path, { folder = false } = {}) {
  if (!branchMode()) {
    return folder ? texFiles.removeDir(guestRun, { path }) : texFiles.remove(guestRun, { path });
  }
  const gone = folder ? filesUnder([...state.branchSession.files], path) : [path];
  return diskApply({ removes: gone });
}

/** What the project lane owes, read from the session's copy. */
async function branchChanges() {
  if (!state.syncable || !state.project) return null;
  const session = state.branchSession;
  const carried = state.project.dirty.snapshot();
  if (!carried.size) return null;
  const writes = [];
  const removes = [];
  for (const path of carried.keys()) {
    if (!projectModule.isTreePath(path) || projectModule.isBuildOutput(path)) continue;
    if (session.files.has(path)) writes.push({ path, bytes: await sessionRead(session, path) });
    else removes.push(path);
  }
  return { index: state.project.index, carried, writes, removes };
}

/** A sync in a branch session: the project lane alone, there being no machine. */
async function branchSync({ autosave = false } = {}) {
  if (state.dirty) await saveNow();
  clearTimeout(state.syncTimer);
  const mark = planner.captured();
  const prepared = await branchChanges();
  const landed = await pushProject(prepared);
  planner.synced(mark);
  if (!landed) planner.projectFailed();
  else if (!autosave) status(prepared ? `Saved to ${currentBranch()}.` : "Nothing to sync.", prepared ? "ok" : "idle");
  return { project: true };
}

/**
 * Start the machine for something only it does. The session's edits go to
 * the branch first, so the boot's pull finds them there; the editor is
 * read-only while it boots, and the machine's session takes over after.
 */
function needMachine(reason) {
  if (state.booted) return Promise.resolve(true);
  if (!state.branchSession) return Promise.resolve(false);
  if (state.machineStarting) return state.machineStarting;
  state.machineStarting = (async () => {
    try {
      log(`${reason}: starting the machine; this tab's edits go to the branch first, and its disk takes them from there`);
      status(`Starting the machine (${reason})…`, "idle");
      if (state.syncable) await doSync({});
      if (state.syncable && (owedPaths().length || state.dirty)) {
        throw new Error("the edits did not reach the branch, so the machine was not started: it would start without them");
      }
      const session = state.branchSession;
      // The boot claims the machine's lease; a session holds none. (When one
      // did, the boot's own uniqueHolderName() found the session's name taken
      // by this very tab, minted another, took the lease for another tab's
      // and waited for it to lapse -- measured on github.com.)
      if (state.keeper) { state.keeper.stop(); state.keeper = null; }
      state.lease = null;
      state.syncable = false;
      // Read-only while it boots, from the session's copy (glanceOpen()).
      state.glance = { read: (path) => sessionRead(session, path), files: [...session.files] };
      if (state.currentFile && !state.previewing) {
        view.setState(EditorState.create({ doc: view.state.doc, extensions: [editorExtensions, EditorState.readOnly.of(true)] }));
        reconfigureEditor();
        state.glanceShown = true;
      }
      state.branchSession = null;
      const up = new Promise((resolve, reject) => { state.onBooted = { resolve, reject }; });
      $("boot").disabled = false;
      $("boot").click();
      await up;
      return true;
    } finally {
      state.machineStarting = null;
    }
  })();
  return state.machineStarting;
}

/**
 * Stop the machine and carry on without it: needMachine() the other way.
 * A machine, once started, ran until the tab closed, though with the tab's
 * engine or GitHub's nothing but the terminal needs it: a gigabyte of the
 * tab's memory, its CPU at the prompt, and the lease, a commit on
 * <branch>-lease every four minutes, keeping other tabs and devices to
 * waiting or Take over.
 *
 * The disk is the only copy of what the branch does not hold, so the stop
 * syncs first, both lanes, and refuses while anything is still owed after
 * it (stopProblem() in src/tex/editing.js says why); the editor takes no
 * edit meanwhile. Then the lease goes, the emulator is destroyed with what
 * the boot learned of it, and the page is a branch session
 * (openBranchSession()) on the project files as this tab last committed or
 * took them: built here, not read back from the branch, whose ref reads lag
 * its writes on GitHub (as createProjectBranch() does). The open file keeps
 * its undo history (a branch session reopens it from the kept state), and the
 * PDF stays. A command in the terminal starts the machine again.
 */
function stopMachine() {
  if (state.machineStopping) return state.machineStopping;
  const now = () => ({
    engine: engineKind(), compiling: state.compiling, terminal: termBusy,
    starting: !!state.machineStarting || !state.bootDone, leaseWait: state.leaseWait,
    known: !!(state.project && state.project.known),
    owed: state.project && state.project.known ? owedPaths().length : 0,
    unsaved: state.dirty || queuedLeaveWrites.size > 0, pending: pendingSaves.size, machineOwed: planner.machineOwed
  });
  if (!state.booted) return Promise.resolve(false);
  const before = stopProblem({ ...now(), owed: 0, unsaved: false, pending: 0, machineOwed: false });
  if (before) return Promise.reject(new Error(`The machine was not stopped: ${before}.`));
  state.machineStopping = (async () => {
    hideMachineBar();
    log("stopping the machine: its disk goes to the branch first, then this tab carries on without it");
    status("Stopping the machine: syncing it first…", "idle");
    stopWarmup();
    // A scan after a terminal command that waited out the sync marks what it
    // finds between the sync and the check, the page's own last save
    // included, and the stop then refused, though asked again it worked. No
    // edit comes in meanwhile, so what is owed is synced again, twice at most.
    let release;
    for (let again = 2; ; again--) {
      if (await doSync({}) === null) throw new Error("The machine was not stopped: another writer moved the branch first.");
      release = await guestLock.acquire();
      const nothingOwed = { owed: 0, machineOwed: false };
      if (!again || !stopProblem(now()) || stopProblem({ ...now(), ...nothingOwed })) break;
      release();
    }
    let seen, carry;
    try {
      const problem = stopProblem(now());
      if (problem) throw new Error(`The machine was not stopped: ${problem}.`);
      ({ seen, carry } = sessionFromMachine());
      // From here the machine is gone: nothing below may refuse.
      const lease = state.lease;
      if (state.keeper) { state.keeper.stop(); state.keeper = null; }
      state.lease = null;
      clearLeaseWait();
      planner.stop();
      planner.machineOwed = false;
      clearTimeout(state.saveTimer);
      clearTimeout(state.syncTimer);
      stopBootLog();
      const emulator = state.emulator;
      Object.assign(state, {
        emulator: null, device: null, machine: null, terminal: null,
        booted: false, bootDone: false, syncable: false,
        chrootReady: false, chrootChecked: false, provisioned: false, release: undefined,
        imagePackages: undefined, imageMeta: null, warmToken: null, dmesgOwed: false,
        // The formats lived in the machine's memory (a tmpfs), the answers were its.
        preamble: null, engines: null, fontconfigReady: false, chktex: undefined, scan: null, resolverSet: false
      });
      state.baseFormats.clear();
      copies.clear();
      try { await emulator?.destroy?.(); } catch { /* already gone */ }
      shellGone("the machine stopped; a key here starts it again");
      enable(["lint", "provision"], false);
      await lease?.release().then(
        () => log("the machine's lease is released: another tab or device can start it now", "ok"),
        (err) => log(`the machine's lease was not released (${err.message}); it lapses by itself within ten minutes`, "warn"));
    } finally {
      release();
    }
    try {
      await openBranchSession(seen, { open: state.currentFile, carry });
    } catch (err) {
      throw new Error(`The machine is stopped, but the editor could not carry on without it (${err.message}); reload the page.`);
    }
    log("the machine is stopped; a command in the terminal starts it again", "ok");
    return true;
  })().finally(() => {
    state.machineStopping = null;
    showStopMachine();
  });
  showStopMachine();
  return state.machineStopping;
}

/**
 * What a branch session starts from when the machine stops: the branch's
 * project files as this tab last committed or took them (the project
 * index, which a sync with nothing owed leaves equal to the disk), read
 * from the host by blob id when opened. Ids do not lag as ref reads do.
 */
function sessionFromMachine() {
  const branch = currentBranch();
  const project = state.project;
  const ids = new Map([...project.index].filter(([path]) => projectModule.isTreePath(path) && !projectModule.isBuildOutput(path)));
  if (!ids.size) throw new Error("The machine was not stopped: the branch has no project files yet.");
  const files = [...ids.keys()].sort();
  const reads = new Map();
  const read = (path) => {
    if (!ids.has(path)) return Promise.reject(new Error(`${path} is not in ${branch}'s project files`));
    if (!reads.has(path)) {
      const pending = state.host.readObject(ids.get(path));
      pending.catch(() => reads.delete(path));
      reads.set(path, pending);
    }
    return reads.get(path);
  };
  const main = state.mainDoc && ids.has(state.mainDoc) ? state.mainDoc : chooseMain({ files, saved: null, documents: null });
  return {
    seen: { branch, head: project.seenHead ?? null, machine: true, files, ids, main, read, pdf: async () => null },
    carry: { seenHead: project.seenHead, seenTree: project.seenTree, behind: project.behind, waiting: project.waiting }
  };
}

/** Stop is offered while the machine runs and Compile does not need it. */
function showStopMachine() {
  const button = document.getElementById("stopMachine");
  if (!button) return;
  button.hidden = !(state.booted && state.bootDone && engineKind() !== "machine");
  button.disabled = !!state.machineStopping;
  button.textContent = state.machineStopping ? "Stopping…" : "Stop the machine";
}

/**
 * The engine turned away from the machine while it runs: the machine is
 * offered a stop, once a session, above the editor. Nothing else would say
 * it is still running for nothing.
 */
function offerMachineStop() {
  if (state.stopOffered || !state.booted || !state.bootDone || engineKind() === "machine") return;
  state.stopOffered = true;
  let bar = document.getElementById("machinebar");
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "machinebar";
    bar.setAttribute("role", "status");
    bar.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:6px 10px;font-size:12.5px;" +
      "background:var(--accent-soft, var(--surface-2));color:var(--ink);border-bottom:1px solid var(--rule-soft)";
    const span = document.createElement("span");
    span.style.cssText = "flex:1;min-width:12em";
    span.textContent = "The machine is still running, though Compile no longer uses it. Stopping it syncs it to the " +
      "branch and gives this tab back about a gigabyte of memory; a command in the terminal starts it again.";
    const stop = document.createElement("button");
    stop.id = "machineBarStop";
    stop.type = "button";
    stop.className = "btn";
    stop.textContent = "Stop the machine";
    stop.addEventListener("click", () => { stopMachine().catch(report); });
    const keep = document.createElement("button");
    keep.id = "machineBarKeep";
    keep.type = "button";
    keep.className = "btn";
    keep.textContent = "Keep it running";
    keep.addEventListener("click", hideMachineBar);
    bar.append(span, stop, keep);
    $("editorpane").insertBefore(bar, $("recoverbar"));
  }
  bar.style.display = "flex";
}

function hideMachineBar() {
  const bar = document.getElementById("machinebar");
  if (bar) bar.style.display = "none";
}

// --- the machine's way out ---------------------------------------------------------

/**
 * The machine's internet (src/net/bridge.js): v86's fetch relay ends the
 * guest's HTTP in the page and fetches it from the tab, through the gate
 * here. **On by default**, and turned off per project in this browser (the
 * projects turned off are kept, `tex.internetOff`). It was off by default
 * with a checkbox beside the terminal: a shared project's scripts run in the
 * machine of whoever opens it, and with the internet on could send the
 * project anywhere over https. Weighed against every `apk add`, `pip` or
 * `wget` failing until a box was found and ticked, the owner chose on: the
 * projects opened are one's own and collaborators'. Off still refuses in the
 * tab, and a site asked for then offers the switch (offerInternet()). The
 * switch is read per request, so it takes effect at once, machine running
 * or not. `tex.internet`, the projects turned on while off was the default,
 * is no longer read: every project is on now unless turned off.
 */
const INTERNET_OFF = "tex.internetOff";
function internetOn() {
  const key = projectKey();
  try { return !!key && !rememberedKey(localStorage.getItem(INTERNET_OFF), key); } catch { return !!key; }
}

/**
 * Put the gate in v86's adapter. Called when the emulator is built and again
 * when its shell is up: v86 makes the adapter in its own initialization,
 * which can finish after the constructor returns. Until then the guest has
 * sent nothing, since nothing has asked it to.
 */
function gateNetwork(emulator) {
  gateTunnel(emulator);
  const adapter = emulator && emulator.network_adapter;
  if (!adapter || adapter.gated) return;
  adapter.fetch = bridgeFetch({
    enabled: internetOn,
    pageHost: location.hostname,
    onEvent: (event) => {
      if (event.type === "fetched") log(`internet: ${event.url} (${event.status})`);
      else if (event.type === "refused") log(`internet: refused ${event.href}: ${event.reason}`, "warn");
      else if (event.type === "unreachable") log(`internet: ${event.url} could not be read from this browser (${event.error}); most sites do not allow it (CORS)`, "warn");
      else if (event.type === "off") {
        log(`internet: the machine asked for ${event.href}, and its internet is off`, "warn");
        offerInternet(hostOf(event.href));
      }
    }
  });
  adapter.gated = true;
}

function hostOf(href) {
  try { return new URL(href).hostname; } catch { return ""; }
}

/**
 * The machine's https://, on the emulator's bus rather than in v86's adapter.
 * The adapter ends an HTTP request in the page, so it accepts port 80 and not
 * 443; a port it does not accept is reset, which is why `wget https://…` failed
 * with nothing to say. Here the guest's port-443 connection is taken before
 * that reset, its ClientHello's server_name read, and its bytes carried
 * through a WebSocket relay (src/net/tunnel.js), where TLS runs end to end
 * with the server. v86 names a connection's `sport` from its own side, so 443
 * is the guest asking for TLS.
 *
 * Registered on the bus as soon as the emulator has one -- the adapter is made
 * later, during v86's initialization -- and only once per emulator: this is
 * called when the emulator is built and again when its shell is up.
 */
function gateTunnel(emulator) {
  const bus = emulator && emulator.bus;
  if (!bus || typeof bus.register !== "function" || emulator.tunnelGated) return;
  emulator.tunnelGated = true;
  bus.register("tcp-connection", (connection) => {
    if (!connection || connection.sport !== 443) return;
    acceptTunnel(connection, {
      enabled: internetOn,
      pageHost: location.hostname,
      relay: () => tunnelRelay(location),
      auth: tunnelSignin,
      onEvent: (event) => {
        if (event.type === "opened") log(`internet: ${event.host}:443 through the relay`);
        else if (event.type === "refused") log(`internet: refused https://${event.host || "?"}: ${event.reason}`, "warn");
        else if (event.type === "off") {
          log(`internet: the machine asked for https://${event.host || ""}, and its internet is off`, "warn");
          offerInternet(event.host);
        }
      }
    });
  });
}

/**
 * The sign-in the deployed relay asks for: this page's GitHub token, renewed
 * first when it is about to expire. Only a github.com sign-in is sent (the
 * relay asks GitHub who it is); a GitLab or Forgejo one, or the smoke test's
 * in-memory host, sends none, and the deployed relay then says it takes a
 * GitHub sign-in.
 */
async function tunnelSignin() {
  const host = state.host;
  if (!host || host.endpoint !== "https://api.github.com" || !host.token) return null;
  try { await host.renewToken?.(); } catch { /* the token as it is */ }
  return host.token || null;
}

/**
 * The switch, made here so both pages have it: in editor.html's settings
 * (`#internetSlot`, the gear on the rail), since it is on by default and
 * rarely turned; on the classic page beside the terminal's input, as it was.
 */
function showInternet() {
  let label = document.getElementById("internetSwitch");
  if (!label) {
    const slot = document.getElementById("internetSlot");
    label = document.createElement("label");
    label.id = "internetSwitch";
    label.htmlFor = "internetOn";
    label.title = "Let this project's machine reach the web: http:// addresses are fetched by this browser, " +
      "and https:// ones go through the relay tunnel.json names for this page. Sites that do not allow " +
      "cross-origin reads do not answer; this computer and private networks never do. " +
      "Off: nothing leaves the tab. On unless turned off; kept for this project in this browser.";
    if (!slot) label.style.cssText = "display:inline-flex;align-items:center;gap:4px;margin-left:8px;flex:none;font-size:12px;cursor:pointer";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.id = "internetOn";
    box.addEventListener("change", () => setInternet(box.checked));
    label.append(box, document.createTextNode(slot ? " The machine's internet" : "Internet"));
    if (slot) slot.replaceWith(label);
    else (document.getElementById("stopMachine") || document.getElementById("startMachine") || $("termInput")).insertAdjacentElement("afterend", label);
  }
  document.getElementById("internetOn").checked = internetOn();
}

/** The switch's one way to turn: the box beside the input and the bar below. */
function setInternet(on) {
  const key = projectKey();
  const box = document.getElementById("internetOn");
  if (!key) { if (box) box.checked = false; return false; }
  try {
    const stored = localStorage.getItem(INTERNET_OFF);
    localStorage.setItem(INTERNET_OFF, on ? forgetKey(stored, key) : rememberKey(stored, key));
  } catch { /* ignore */ }
  if (box) box.checked = on;
  if (on) hideInternetBar();
  log(on
    ? `internet on for ${currentBranch()}: the machine's http:// requests are fetched by this tab, ` +
      "and its https:// connections go through the relay tunnel.json names for this page"
    : `internet off for ${currentBranch()}: nothing the machine asks for leaves this tab`);
  status(on ? "The machine's internet is on." : "The machine's internet is off.", "idle");
  return true;
}

/**
 * The machine asked for a site while its internet is off: the switch is
 * offered where the command was typed, naming the site, rather than left
 * for the reader to find beside the input. Off stays the default -- a shared
 * project's script runs in the machine of whoever opens it, and with the
 * internet on it could send the project anywhere over https:// -- but it is
 * the reader's choice made at the moment it matters. "Not now" keeps it off
 * and asks no more this session; the guest's own command was already told
 * (wget prints the page's refusal).
 */
function offerInternet(host) {
  if (state.internetDeclined || internetOn() || !projectKey()) return;
  const row = document.getElementById("termrow");
  if (!row) return;
  let bar = document.getElementById("internetbar");
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "internetbar";
    bar.setAttribute("role", "status");
    bar.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:6px 10px;font-size:12.5px;" +
      "background:var(--warn-soft);color:var(--warn);border-top:1px solid var(--rule-soft)";
    const span = document.createElement("span");
    span.id = "internetText";
    span.style.cssText = "flex:1;min-width:12em";
    const on = document.createElement("button");
    on.id = "internetBarOn";
    on.type = "button";
    on.className = "btn";
    on.textContent = "Turn on the internet";
    on.title = "For this project in this browser; the switch in the settings (beside the terminal's input on the classic page) turns it off again";
    on.addEventListener("click", () => {
      if (setInternet(true)) status("The machine's internet is on: run the command again.", "ok");
    });
    const later = document.createElement("button");
    later.id = "internetBarLater";
    later.type = "button";
    later.className = "btn";
    later.textContent = "Not now";
    later.addEventListener("click", () => { state.internetDeclined = true; hideInternetBar(); });
    bar.append(span, on, later);
    row.parentNode.insertBefore(bar, row);
  }
  document.getElementById("internetText").textContent =
    `The machine tried to reach ${host || "a site on the internet"}, and its internet is off for this project. ` +
    "Turned on, it reaches the web through this browser; only do so for commands you trust.";
  bar.style.display = "flex";
}

function hideInternetBar() {
  const bar = document.getElementById("internetbar");
  if (bar) bar.style.display = "none";
}

// --- boot ----------------------------------------------------------------------

/**
 * Bring up a machine sized for TeX rather than for the blank-disk demos: a
 * 1.75-gigabyte disk (the spike measured about 1 GB installed; a browser
 * refuses one ArrayBuffer near 2 GiB, so the size lives in profile.js with
 * the measurement), one gigabyte of RAM (a warm pass needs it; the 128 MB
 * default will not hold the format).
 */
$("boot").addEventListener("click", async (event) => {
  // The editor page's opening screen calls this button Open, and a person
  // pressing it (a trusted click: the page's own clicks, when something
  // needs the machine, are not) means "open the project": it connects when
  // the form has not, and opens without the machine for GitHub or the tab's
  // engine, as the projects page's link does. It booted the machine
  // whatever the engine, and said "Connect first." before a Connect.
  if (event.isTrusted && document.getElementById("opening") && !state.booted && !state.branchSession &&
      !state.machineStarting && $("branch").value.trim()) {
    if (!state.host && !(await connectRepository())) return;
    githubEngineOption();
    if (await openWithoutMachine($("branch").value.trim())) return;
  }
  if (!state.host) { status("Connect first.", "bad"); return; }
  // The branch field names the machine from here on; it unlocks if boot fails.
  enable(["boot", "connect", "branch"], false);
  setMachineState("starting");
  const branch = $("branch").value.trim() || `tex-${Date.now().toString(36)}`;
  $("branch").value = branch;
  try { localStorage.setItem("tex.branch", branch); } catch { /* ignore */ }

  let bootHold = null;
  const steps = stepTimes();
  try {
    state.imagePackages = undefined;
    state.imageMeta = null;
    // The branch's readable copy of the sources: `index` is what the branch's
    // project/ tree held at the last pull or commit, `dirty` the workspace
    // paths this session has saved and not yet pushed.
    // `note` labels the next project commit (a restore says it is one).
    // `known`: `index` is the branch's (a pull or a commit set it), not the
    // empty map a failed pull leaves; `recorded` is the text of the disk's
    // record of it (src/tex/project.js BASE_PATH), as last read or written.
    state.project = { index: new Map(), dirty: new DirtyPaths(), note: null, known: false, recorded: null };
    state.syncable = false;

    // The branch's manifest decides the geometry when the branch exists; for
    // a branch that does not, the prebuilt image does, if one is served.
    // Either way the disk's origin is settled before the emulator is built:
    // a machine cannot change its base later without its chunks hydrating
    // onto the wrong disk.
    //
    // The image's length and record are asked for at once with the branch,
    // not after it: three round trips that each waited on the one before, and
    // a branch on the image needs all three.
    const rawHead = headLength(asset(IMAGE.url));
    const imageRecord = servedImageMeta();
    const imageHead = imageLength(rawHead, imageRecord);
    // So are the v86 build and the machine saved at its prompt, which an
    // image boot restores (bootState() below). The state is ~24 MB, and v86
    // started its download only once the emulator was built, after the
    // branch's reads; it is fetched here when the image's record names one,
    // and dropped if this boot does not restore it. And this tab's holder
    // name for the lease, which waits a quarter of a second for another tab
    // to object (uniqueHolderName()): it held up the restore by that much.
    const v86Version = servedV86Version();
    // The emulator itself, which editor.html loads only now (loadV86()).
    const emulatorLoaded = loadV86();
    emulatorLoaded.catch(() => { /* awaited before the emulator is built */ });
    const stateFetch = new AbortController();
    const savedState = imageRecord.then((meta) => (meta && meta.state ? fetchSavedState(meta.state, stateFetch.signal) : null));
    const holderName = uniqueHolderName();
    const peeked = await peekManifest(branch);
    steps.mark("branch");
    const existingManifest = peeked ? peeked.manifest : null;
    let imageBytes = null;
    let imageId = null;
    let imageMeta = null;
    if (existingManifest) {
      const reachable = existingManifest.base === IMAGE.url
        ? await imageHead
        : existingManifest.baseIsBlank ? 0 : await headLength(existingManifest.base);
      if (!existingManifest.baseIsBlank && reachable === null) {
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
        imageMeta = await imageRecord;
        imageId = imageMeta ? imageMeta.sha256 : null;
      }
    } else {
      imageBytes = await imageHead;
      if (imageBytes === null) {
        log(`no prebuilt TeX image at ${asset(IMAGE.url)}; booting a blank disk, and ` +
            `Install TeX will be needed`, "warn");
      } else {
        imageMeta = await imageRecord;
        imageId = imageMeta ? imageMeta.sha256 : null;
      }
    }
    const geometry = baseGeometry({ existing: existingManifest, imageBytes, imageId });
    steps.mark("image");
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
        // The image is fetched from wherever assets.json puts it; the base the
        // manifest records stays IMAGE.url (src/tex/assets.js).
        url: geometry.base === IMAGE.url ? asset(IMAGE.url) : geometry.base, size: diskSize,
        async: true, fixed_chunk_size: PROFILE.chunkSize
      };
      // The same image as zstd parts, when pack-image.mjs packed them from
      // this very build (the record names the digest it read): the TeX tree
      // a boot and a compile read compresses ~2-3x over the wire. The base
      // the branch records stays the image itself -- parts are a transport,
      // not a different disk -- and a part-file buffer is read through
      // guardPartReads (src/device/v86.js), which keeps writes visible.
      //
      // v86 names each part by splitting this URL at the first dot that
      // reaches the end (its pattern is /\.[^\.]+(\.zst)?$/, and the leftmost
      // match wins), so "../spikes/..." became ".-0-262144./spikes/...zst" and
      // every part 404'd -- which v86 retries forever, and the BIOS's first
      // read of the disk never returned. A dotted host does the same. So
      // beside the app the URL handed over is path-absolute with ".zst" its
      // only dot, and on an asset host the parts are named .img.zst, a double
      // extension the pattern matches whole (partsUrl() in src/tex/assets.js);
      // a URL v86 would name wrongly is not used.
      const parts = imageMeta && imageMeta.parts;
      const partsAt = partsUrl(asset(IMAGE.parts), location.origin);
      if (geometry.base === IMAGE.url && parts && parts.sha256 === imageMeta.sha256 &&
          parts.bytes === diskSize && Number.isInteger(parts.chunkSize) && parts.chunkSize > 0 && partsAt) {
        hda = {
          url: partsAt, size: diskSize,
          async: true, use_parts: true, fixed_chunk_size: parts.chunkSize
        };
      }
      // An asset host may carry the parts alone. Without them usable and with
      // no raw image either, v86 would ask for the missing file forever.
      if (geometry.base === IMAGE.url && !hda.use_parts && await rawHead === null) {
        throw new Error(`the TeX image is not reachable: neither ${asset(IMAGE.url)} nor usable parts beside ` +
          `${asset(IMAGE.parts)} (check assets.json and that the asset host sends CORS headers)`);
      }
    }

    // A machine saved at its prompt, restored in place of the kernel's boot
    // (spikes/tex/boot-state.mjs; 0.7 s to a working prompt against 7.8 s
    // booting, measured in Node) when its record is this page's: same v86,
    // memory and disk, on the served image. The kernel and initramfs are not
    // fetched then; the state carries them. v86 restores inside its own init,
    // in the same turn that builds the disk, so the device -- and with it
    // hydration and the prefetch below -- only appears after the restore,
    // which would otherwise reset the blocks they wrote.
    const stateBytes = imageMeta && imageMeta.state ? await savedState : null;
    const fromState = bootState(imageMeta && imageMeta.state, {
      version: imageMeta && imageMeta.state ? await v86Version : null,
      ramMb: PROFILE.ramMb, diskBytes: diskSize,
      onImage: !geometry.baseIsBlank && geometry.base === IMAGE.url,
      servedBytes: stateBytes ? stateBytes.byteLength : null
    });
    if (!fromState) stateFetch.abort();
    steps.mark("state");
    // No speaker: a TeX machine makes no sound, and v86's closes its
    // AudioContext on destroy(), which a stopped machine then touched
    // ("AudioContext is closed", stopMachine()).
    const options = { ...bootOptions({}), memory_size: PROFILE.ramMb * 1024 * 1024, hda, disable_speaker: true,
      // The way out (src/net/bridge.js): v86's fetch relay on guest/init's
      // addresses, its fetch gated per project (gateNetwork()). The card is
      // the one the saved machine already has; only the page's side is new.
      // A restore keeps the saved machine's MAC address: v86 otherwise gives
      // the card a new one while the guest's driver goes on sending from the
      // saved one, and the card dropped every answer the relay addressed to
      // it (measured: ARP answered, nothing received). Each tab's link is its
      // own, so every machine having that address costs nothing.
      preserve_mac_from_state_image: true,
      net_device: { type: "ne2k", relay_url: "fetch", router_ip: LINK.router, vm_ip: LINK.guest } };
    // The shell's own serial port (the terminal panel's Shell): a cold boot
    // always has it; a restore only when the saved machine was saved with it,
    // since v86 restores a port the state does not carry by reading its
    // missing record, and fails. Without it the terminal is the console's.
    state.shellPort = !fromState || imageMeta.state.uart1 === true;
    if (state.shellPort) options.uart1 = true;
    if (fromState) {
      // The bytes in hand: v86's loader hands a buffer to the same restore
      // as the download of a URL (raw zstd either way), and a buffer of the
      // recorded size cannot be the missing file v86 would retry forever.
      options.initial_state = { buffer: stateBytes };
      delete options.bzimage;
      delete options.initrd;
    }
    await emulatorLoaded;
    state.emulator = new V86(options);
    gateNetwork(state.emulator);
    wireSerial();
    wireShell(state.emulator);
    // The restored shell printed its prompt before it was saved; a newline
    // asks it for a fresh one, which is what waitForPrompt watches for.
    if (fromState) state.emulator.add_listener("emulator-loaded", () => state.emulator.serial0_send("\n"));
    // From here to the shell prompt, completed console lines are also kept as
    // the boot log, so the kernel's story survives the shell's noise.
    startBootLog();

    state.device = new V86Device({
      emulator: state.emulator,
      diskSize,
      // Through the runner's queue: typed straight onto the console, the
      // flush could land between another operation's commands.
      flush: runnerFlush(guestRun),
      onEvent: (e) => log(`device ${e.type}: ${e.path}`)
    });
    await state.device.waitForDevice(30000);
    steps.mark("emulator");

    // What a boot and a first compile read from the image, fetched now, in
    // parallel, while the kernel boots without touching the disk -- rather
    // than one chunk at a time with the guest waiting on each
    // (src/device/prefetch.js). A hint from the image's record; without one,
    // or on a disk not streamed from the image, v86 fetches on demand as ever.
    if (!geometry.baseIsBlank && geometry.base === IMAGE.url && imageMeta && imageMeta.warm) {
      const { chunks, chunkSize } = imageMeta.warm;
      // Not the chunks this branch has rewritten: hydration brings those from
      // the host and its writes win, so the image's copy would be read only
      // to be overwritten. The peek already holds the manifest that says so.
      const skip = existingManifest
        ? { chunks: Object.keys(existingManifest.chunks || {}), chunkSize: existingManifest.chunkSize }
        : null;
      const warm = Array.isArray(chunks) ? chunks : [];
      const ranges = prefetchRanges(warm, chunkSize, { size: diskSize, skip });
      const total = (list) => list.reduce((n, r) => n + r.length, 0);
      const spared = skip ? total(prefetchRanges(warm, chunkSize, { size: diskSize })) - total(ranges) : 0;
      if (spared) {
        log(`${(spared / 1048576).toFixed(1)} MB of the image's warm set is this branch's own, ` +
            "so the restore brings it and the prefetch does not");
      }
      const started = performance.now();
      // Four streams: a browser keeps six connections per origin, and v86's
      // own fetches -- the guest waiting on a chunk this set lacks -- must
      // not queue behind the prefetch.
      prefetch(state.device.buffer, ranges, { concurrency: 4 }).then(
        ({ bytes }) => {
          if (bytes) {
            log(`read ${(bytes / 1048576).toFixed(1)} MB of the image ahead of the guest ` +
                `in ${((performance.now() - started) / 1000).toFixed(1)} s` +
                (hda.use_parts ? " (as zstd parts)" : ""));
          }
        },
        () => { /* a hint; v86 fetches whatever this did not */ }
      );
    }

    // A duplicated tab inherits its original's stored holder name; asking the
    // other tabs first is what keeps the two from both "holding" the lease.
    const lease = new Lease({ host: state.host, branch, holder: await holderName });
    state.lease = lease;
    state.machine = new Machine({
      host: state.host, device: state.device, branch,
      cipher: null, governor: state.governor, lease,
      cache: objectCache
    });
    steps.mark("holder");
    const { existing, projectOnly: onProjectBranch } = await state.machine.load({
      diskSize, chunkSize: PROFILE.chunkSize,
      base: geometry.base, baseIsBlank: geometry.baseIsBlank,
      baseId: geometry.baseId,
      projectOnly: !!(peeked && peeked.projectOnly),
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
    // The record of the image this disk is, once that is settled; the install
    // index trusts the files served beside the image only on its say-so.
    state.imageMeta = !geometry.baseIsBlank && geometry.base === IMAGE.url && imageId ? imageMeta : null;

    // The lease is one write on the branch; the restore is many reads of it.
    // Neither waits on the other, so both start now. The restore is the long
    // one, and running them in sequence added the lease's round trips to it.
    state.bootFailed = false;
    steps.mark("load");
    const leasing = (async () => {
      const leaseStarted = performance.now();
      try {
        // Taken, taken over from a tab of this browser that has closed, or
        // held elsewhere and waited for (claimLease(), leaseWaitFor()).
        const claim = await claimLease(lease);
        steps.aside("lease", performance.now() - leaseStarted);
        // The boot may have given up while this was in flight. A lease on a
        // machine that did not come up is not kept and not renewed; the next
        // attempt, here or elsewhere, is not met with a lock on nothing.
        if (state.bootFailed) {
          if (claim.held) await lease.release().catch(() => {});
          return;
        }
        if (!claim.held) {
          leaseWaitFor(lease, branch, claim);
          return;
        }
        if (claim.tookOver) {
          log(`${branch} was held by ${claim.tookOver}, a tab of this browser that has closed; this tab takes it over`, "ok");
        }
        keepLease(lease, branch);
      } catch (err) {
        log(`${err.message}. This tab can run the machine but cannot sync it`, "warn");
      }
    })();

    const restoring = [];
    if (existing) {
      log(`restoring ${branch} onto the disk`);
      const hydrating = performance.now();
      restoring.push(state.machine.hydrate({
        onProgress: ({ applied, total, cached }) => {
          if (applied === total || applied % 25 === 0) {
            status(`Restoring ${applied} of ${plural(total, "chunk")}` +
                   (cached ? `, ${cached} from this browser.` : "."), "idle");
          }
        }
      }).then((result) => {
        log(`restored ${plural(result.chunks, "chunk")} in ${((performance.now() - hydrating) / 1000).toFixed(1)} s: ` +
            `${result.cached} from this browser's copy, ${result.fetched} downloaded`, "ok");
        return result;
      }));
    }

    // The guest waits for the restore, whose chunks must be on the device
    // before it reads them, and not for the lease, which only a commit
    // needs. It used to wait for both: on github.com a lease is about eight
    // requests in a row, and on a new branch, or a restore from this
    // browser's copy, those were the longest wait of the boot. The adoption
    // below is the first step that writes to the branch; it waits there.
    await Promise.all(restoring);
    steps.mark("restore");

    state.device.start();
    await waitForPrompt(180000);
    steps.mark("prompt");
    log(fromState ? "shell is up, restored from the image's saved machine" : "shell is up");
    gateNetwork(state.emulator);
    stopBootLog();
    // The kernel's ring buffer joins the Boot log when that tab is opened
    // (captureDmesgOnce()): it was two commands and a read of tens of
    // kilobytes on every boot's path, for a tab most boots never show.
    state.dmesgOwed = true;

    // A restored machine's clock reads the moment it was saved -- \today and
    // a PDF's dates would come from it -- and its random pool is the same in
    // every session. Both are put right before anything else runs, in the
    // command that mounts the disk and reads its release (openDisk()): just
    // after a restore every guest command is slow, and these were five.
    const clock = fromState
      ? `date -s @${Math.floor(Date.now() / 1000)} >/dev/null 2>&1; printf '%s' ` +
        `${[...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("")} > /dev/urandom`
      : "";
    const opened = await alpineModule.openDisk(guestRun, { before: clock });
    let installed = opened.release;
    if (!opened.mounted) {
      // A disk that would not mount that way -- blank and owed a format,
      // mounted already -- goes the careful way, which tells those apart.
      const empty = Object.keys(state.machine.manifest.chunks).length === 0;
      await fsModule.open(guestRun, { allowFormat: empty, binds: [] });
      installed = await alpineModule.release(guestRun);
    }
    log("disk mounted");
    steps.mark("mount");

    // The buttons come on here, but the pull, the adoption and the first open
    // below are still talking to the guest: a compile or a sync pressed now
    // waits for them rather than running between their commands.
    bootHold = await guestLock.acquire();
    state.booted = true;
    enable(["sync", "compile", "cleanCompile", "addFiles", "uploadFiles", "newFile", "mainDoc", "engineKind", "compiler",
      "autoCompile", "onlyChapter", "wordCount", "history", "zipProject", "lint", "switch"], true);
    applyEngineKind();
    $("termInput").disabled = false;
    termPlaceholder();

    // A distribution on the disk means the chroot can be prepared, which is
    // what every later step -- install, compile, the terminal -- needs; the
    // release was asked with the mount. Neither the chroot's mounts nor what
    // it can run (apk, TeX, which engines) is asked here: the pull, the scan
    // and the first open below all work outside the chroot. Both happen once
    // the boot is done (probeMachine()), and anything that runs in the chroot
    // before then puts the mounts up itself, as it does after every sync
    // took them down (ensureChroot()). apk and pdflatex starting for the
    // first time in a session were 2.8 s of a 5.5 s boot in the smoke test;
    // the mounts, one command, still 1.1-1.5 s just after a restore, every
    // guest program running cold.
    state.release = installed;
    if (installed === null) enable(["provision"], true);

    // The branch's readable copy of the sources comes down before the first
    // listing: after a restore it is what makes the workspace exactly the
    // branch's, and for a branch whose files so far only lived in disk chunks
    // it finds nothing and changes nothing.
    let pulled = null;
    // A new machine on a project's branch pulls its files onto the fresh disk too.
    if (existing || onProjectBranch) {
      try {
        pulled = await projectModule.pull(guestRun, state.emulator, state.host, {
          branch,
          // Boot's peek read this branch's ref and tree to find the manifest.
          // Handing them over is the difference between one read of the tree
          // and two on every boot of an existing machine.
          attached: peeked
        });
        state.project.index = pulled.index;
        state.project.known = true;
        state.project.recorded = pulled.base ? projectModule.baseText(pulled.base) : null;
        // The bytes the pull read anyway, so a file opens while the guest is busy.
        for (const [path, bytes] of pulled.copies) copies.put(path, bytes);
        if (pulled.applied.length || pulled.removed.length) {
          log(`project: ${pulled.applied.length} file${pulled.applied.length === 1 ? "" : "s"} ` +
              `pulled from the branch` +
              (pulled.removed.length ? `, ${pulled.removed.length} removed` : ""), "ok");
        }
        // Changed on this disk since it last matched the branch, so newer
        // than project/ (src/tex/project.js pull()): kept, and owed to the
        // project lane, which the next sync brings up to them.
        if (pulled.kept.length) {
          for (const path of pulled.kept) state.project.dirty.mark(path);
          const newer = pulled.kept.filter((path) => !pulled.conflicts.includes(path));
          if (newer.length) {
            log(`project: ${newer.join(", ")} ${newer.length === 1 ? "is" : "are"} newer on the disk ` +
                "than the branch's project files (a project commit did not land, or the terminal changed them); " +
                "kept as the disk has them, and committed with the next sync", "warn");
          }
          if (pulled.conflicts.length) {
            log(`project: ${pulled.conflicts.join(", ")} changed both on the branch and on this disk since they ` +
                `last matched; the disk's copies are kept and committed with the next sync, and the branch's ` +
                `stay in its history at ${pulled.head.slice(0, 8)}`, "warn");
          }
          scheduleSync();
        }
      } catch (err) {
        // The index stays unknown, and with it the project lane stays off
        // (commitProject): from an empty index a commit sends the workspace
        // as the whole project, which on GitHub replaces project/ with it.
        pulled = null;
        log(`project: pull failed: ${err.message}. This session does not commit the project's files, ` +
            "since the branch's are not known; the machine still syncs, and a reload tries again", "warn");
      }
    } else {
      // A branch that does not exist yet has no project files to lose.
      state.project.known = true;
    }

    steps.mark("pull");
    await refreshFiles();
    steps.mark("scan");
    // Files made on this disk since it last matched the branch -- saved
    // before a project commit that never landed, or made behind the editor:
    // the first scan is a baseline and marks none of them, so they are owed
    // here (src/tex/project.js newOnDisk()).
    if (pulled) {
      const tracked = guestChanges(new Map(), state.scan, { index: state.project.index }).changed;
      const added = projectModule.newOnDisk(pulled, tracked);
      if (added.length) {
        for (const path of added) state.project.dirty.mark(path);
        log(`project: ${added.join(", ")} ${added.length === 1 ? "is" : "are"} on the disk but not on the branch ` +
            "(made since the disk last matched it); added with the next sync", "warn");
        scheduleSync();
      }
    }
    // A branch that exists but whose files have only ever lived in disk chunks
    // becomes readable on its next boot: with no project/ tree there is no
    // index, the first commit sends the whole workspace, and the user does not
    // have to know a migration was owed. Only an existing branch, though: on a
    // fresh name the machine has not committed yet, and a project commit here
    // would create the branch without a manifest, which the machine's first
    // sync cannot then establish on. A new branch adopts on its first sync.
    // And only after a pull that succeeded: one that failed leaves the index
    // empty too, and adopting then replaced the branch's project/ with the disk.
    // Edits an earlier session of this browser saved here and lost with its
    // tab, offered back (offerJournal()); read beside the copies the pull
    // made, so usually no guest command at all.
    await offerJournal();
    await leasing;
    steps.mark("lease");
    if (existing && state.syncable && state.project.known && !state.project.index.size && state.files.length) {
      if (!await commitProject({ message: "project: initial import from the machine" })) planner.projectFailed();
    }
    if (!state.files.length) {
      // A new project made from a template or a .zip starts with those files.
      const seeded = !existing && await seedProject(branch);
      if (!seeded) await starterDocument();
    }
    // The main document first; the first file in sorted order can be a figure.
    // From the page's copy when it has one: the pull read it and the starter
    // wrote it with the guest held since, so the disk is not asked again --
    // a command on the boot's path, or behind it as the copy's check.
    // The file the glance was showing, if the disk has it: the user may have
    // opened another one while the machine came up.
    const glanced = state.glance && state.files.includes(state.currentFile) ? state.currentFile : null;
    state.glance = null;
    await openFile(glanced ?? state.mainDoc ?? state.files.find((f) => /\.tex$/i.test(f)) ?? state.files[0],
      { refresh: false, trusted: true });
    steps.mark("open");
    log(steps.line("booted"));
    bootHold();
    bootHold = null;
    if (state.leaseWait) {
      status(`${branch} is open elsewhere; this tab is not saving to the branch yet.`, "warn");
    } else {
      status(existing || onProjectBranch
        ? `Running, attached to ${branch}.`
        : `Running. ${branch} is created by the first sync.`, "ok");
    }
    // What the machine can run, now that nobody waits on it (probeMachine()).
    // Then, on a machine with TeX, the install index loads, not inside the
    // first compile: on the image it is two fetches and a parse, otherwise
    // its reads queue behind nothing, the guest being idle once boot is done.
    // It never rejects. Then the engine's first run, which the first compile
    // would otherwise pay for.
    if (installed !== null) {
      probeMachine().then(async () => {
        if (state.provisioned) {
          autoInstaller();
          // The PDF the disk already holds, before the warm-up takes the
          // guest: a session's first sight of its document should not wait
          // for a click (showLastPdf()).
          await showLastPdf().catch(() => {});
          warmEngine();
        }
      });
    }
    // The WASM pdfLaTeX lane's packs, when that is what this tab compiles with.
    state.bootDone = true;
    setMachineState("on");
    if (terminalShown()) startShell();
    // A branch session that asked for the machine carries on (needMachine()).
    state.onBooted?.resolve();
    state.onBooted = null;
    preloadBusytex();
    if (panel.tab === "boot") captureDmesgOnce();
  } catch (err) {
    bootHold?.();
    state.bootFailed = true;
    state.onBooted?.reject(err);
    setMachineState("off");
    state.onBooted = null;
    log("ERROR: " + err.message, "bad");
    status(err.message, "bad");
    // A boot that failed is not a machine, so it must not keep renewing the
    // lease as if it were. Left alone, a failed tab holds the branch for as
    // long as it stays open, and the next attempt -- here, after a reload, or
    // in another tab -- is refused by a lock on a machine nobody is running.
    if (state.keeper) { state.keeper.stop(); state.keeper = null; }
    // Release this boot's lease before Boot is enabled again, so the release
    // cannot land on a lease a retry has just taken.
    const staleLease = state.lease;
    state.lease = null;
    // The emulator autostarts in its constructor (app/guest-image.js), and its
    // serial output is wired into the one Terminal before any of the steps
    // that can throw. Left running, a retry starts a second machine whose
    // output lands in the same tail the runner reads command completion from,
    // and whose disk is never synced.
    stopBootLog();
    try { state.emulator?.destroy?.(); } catch { /* already gone */ }
    planner.stop();
    clearTimeout(state.saveTimer);
    clearTimeout(state.syncTimer);
    state.emulator = null;
    state.device = null;
    state.machine = null;
    state.terminal = null;
    state.booted = false;
    state.syncable = false;
    clearLeaseWait();
    state.chrootReady = false;
    state.chrootChecked = false;
    state.provisioned = false;
    shellGone("the machine did not start");
    await staleLease?.release().catch(() => {});
    enable(["boot", "connect", "branch"], true);
  }
});

// --- the lease: held, waited for, taken over ------------------------------------

/**
 * Keep a lease this tab holds: renewed every few minutes, and released when
 * the page goes. A keeper that finds it lost -- another tab took it over --
 * turns this tab to waiting for it, rather than to "no longer syncs" until a
 * reload, which is what it did.
 */
function keepLease(lease, branch) {
  clearLeaseWait();
  state.keeper = new LeaseKeeper({
    lease,
    onTrouble: (err, { expired }) => {
      log(`lease renewal failed (${err.message}); retrying every 30 s` +
          (expired ? ". The lease may have lapsed, so syncs are refused until it renews" : ""), "warn");
      if (expired) status(`${branch}: the lease could not be renewed and may have lapsed. Retrying.`, "warn");
    },
    onRecovered: () => {
      log("lease renewed again", "ok");
      status(`Running, attached to ${branch}.`, "ok");
    },
    onLost: (err) => {
      // Somebody else has the branch now. This tab keeps its machine running,
      // but writing to the branch would be a second writer; it waits instead.
      log(`${err.message}. This tab stops saving to the branch; its edits stay on this machine`, "bad");
      lease.read().then(
        (now) => leaseWaitFor(lease, branch, { holder: (now && now.holder) || err.holder || "another tab", expiresAt: now && now.expiresAt }),
        () => leaseWaitFor(lease, branch, { holder: err.holder || "another tab", expiresAt: null })
      );
    }
  });
  state.keeper.start();
  state.syncable = true;
  if (!lease.releasesOnHide) {
    lease.releasesOnHide = true;
    addEventListener("pagehide", () => {
      // Only the lease this boot took: a failed boot releases its own and
      // sets state.lease aside, and a later boot's lease must not be
      // released by this old listener. release() lets go only of a lease
      // this tab still holds.
      if (state.lease === lease) lease.release().catch(() => {});
    }, { once: true });
  }
}

/**
 * Another tab or device holds the branch. This tab runs the machine and keeps
 * the edits on its disk, starts no sync, says so above the editor with a way
 * to take over, and asks again when that lease lapses. It used to warn in the
 * console only, and the first Sync failed with "is held by tab-x, not by
 * tab-y" for the rest of the session.
 */
function leaseWaitFor(lease, branch, { holder, expiresAt }) {
  if (state.lease !== lease) return;
  state.syncable = false;
  clearTimeout(state.syncTimer);
  clearTimeout(state.leaseRetry);
  state.leaseWait = { lease, branch, holder, expiresAt: expiresAt || null };
  const until = expiresAt ? new Date(expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : null;
  showLeaseBar(`${branch} is open in another tab or on another device (${holder})${until ? ` until ${until}` : ""}. ` +
    "Edits here stay on this machine and are not saved to the branch until this tab holds it; " +
    "it takes over by itself when the other lease lapses.");
  log(`${branch} is held by ${holder}${until ? ` until ${until}` : ""}: this tab syncs once it holds the lease ` +
      "(it asks again then, or press Take over)", "warn");
  status(`${branch} is open elsewhere; this tab is not saving to the branch yet.`, "warn");
  const wait = expiresAt ? expiresAt - Date.now() + 3000 : 60000;
  state.leaseRetry = setTimeout(retryLease, Math.min(Math.max(wait, 5000), TTL_MS + 60000));
}

async function retryLease() {
  const wait = state.leaseWait;
  if (!wait || state.lease !== wait.lease || state.syncable) return;
  try {
    const claim = await claimLease(wait.lease);
    if (state.lease !== wait.lease) return;
    if (claim.held) leaseTaken(wait.lease, wait.branch, claim.tookOver ? `${claim.tookOver} has closed` : "the other lease lapsed");
    else leaseWaitFor(wait.lease, wait.branch, claim);
  } catch (err) {
    log(`the lease could not be asked for (${err.message}); asking again in 30 s`, "warn");
    clearTimeout(state.leaseRetry);
    state.leaseRetry = setTimeout(retryLease, 30000);
  }
}

function leaseTaken(lease, branch, why) {
  keepLease(lease, branch);
  log(`this tab now holds ${branch} (${why}) and syncs again`, "ok");
  status(`Running, attached to ${branch}. Syncing again.`, "ok");
  // What was edited meanwhile is owed: the planner sends it.
  scheduleSync();
}

/** The user's choice: this tab writes, and the other learns at its next renewal. */
async function takeOverLease() {
  const wait = state.leaseWait;
  if (!wait) return;
  if (!confirm(`Take over ${wait.branch} from ${wait.holder}?\n\n` +
               "This tab then saves to the branch. The other tab stops saving at its next check, within four " +
               "minutes; edits it has not synced stay in its own browser.")) return;
  const button = document.getElementById("leaseTakeOver");
  if (button) button.disabled = true;
  try {
    await wait.lease.acquire({ steal: true });
    leaseTaken(wait.lease, wait.branch, `taken over from ${wait.holder}`);
  } catch (err) {
    log(`could not take ${wait.branch} over: ${err.message}`, "bad");
    status(`Could not take ${wait.branch} over: ${err.message}`, "bad");
  } finally {
    if (button) button.disabled = false;
  }
}

function clearLeaseWait() {
  clearTimeout(state.leaseRetry);
  state.leaseRetry = null;
  state.leaseWait = null;
  const bar = document.getElementById("leasebar");
  if (bar) bar.style.display = "none";
}

/**
 * The notice above the editor. Made here rather than in the page, so tex.html
 * and editor.html both have it without a change to either; styled from the
 * pages' shared colour variables.
 */
function showLeaseBar(text) {
  let bar = document.getElementById("leasebar");
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "leasebar";
    bar.setAttribute("role", "status");
    bar.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:6px 10px;font-size:12.5px;" +
      "background:var(--warn-soft);color:var(--warn);border-bottom:1px solid var(--rule-soft)";
    const span = document.createElement("span");
    span.id = "leaseText";
    span.style.cssText = "flex:1;min-width:12em";
    const button = document.createElement("button");
    button.id = "leaseTakeOver";
    button.type = "button";
    button.className = "btn";
    button.textContent = "Take over";
    button.title = "Make this tab the one that saves this project to the branch";
    button.addEventListener("click", () => { takeOverLease().catch(report); });
    bar.append(span, button);
    $("editorpane").insertBefore(bar, $("recoverbar"));
  }
  document.getElementById("leaseText").textContent = text;
  bar.style.display = "flex";
}

// --- files changed elsewhere ------------------------------------------------------

/**
 * Files a save held back because the branch's copy changed since this
 * session read it (project.js commit()'s `check`): another tab, another
 * device, a web edit. Each stays owed and is named above the editor with
 * the three answers a merge tool gives: keep mine (sent over theirs), take
 * theirs (this tab's copy becomes the branch's), keep both (mine beside
 * theirs as <name>-mine, theirs in place).
 */
function noteConflicts(conflicts, tried = []) {
  state.conflicts ??= new Map();
  // A path that went through this time is no longer one.
  for (const path of tried) if (!conflicts.some((conflict) => conflict.path === path)) state.conflicts.delete(path);
  for (const conflict of conflicts) {
    if (!state.conflicts.has(conflict.path)) {
      log(`${conflict.path} was ${conflict.theirs === null ? "deleted" : "changed"} elsewhere since this tab read it; ` +
          "this tab's version was not saved over it (keep yours, take theirs or keep both, above the editor)", "warn");
    }
    state.conflicts.set(conflict.path, conflict);
  }
  renderConflicts();
}

function renderConflicts() {
  let bar = document.getElementById("conflictbar");
  const list = [...(state.conflicts || new Map()).values()];
  if (!list.length) { if (bar) { bar.replaceChildren(); bar.style.display = "none"; } return; }
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "conflictbar";
    bar.setAttribute("role", "alert");
    bar.style.cssText = "display:flex;flex-direction:column;gap:6px;padding:6px 10px;font-size:12.5px;" +
      "background:var(--warn-soft);color:var(--warn);border-bottom:1px solid var(--rule-soft)";
    $("editorpane").insertBefore(bar, $("recoverbar"));
  }
  bar.replaceChildren(...list.map((conflict) => {
    const row = document.createElement("div");
    row.className = "conflict";
    row.dataset.path = conflict.path;
    row.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;gap:8px";
    const text = document.createElement("span");
    text.style.cssText = "flex:1;min-width:12em";
    text.textContent = conflict.ours === null
      ? `${conflict.path}: you deleted it here, and it was changed elsewhere since this tab read it.`
      : `${conflict.path} was ${conflict.theirs === null ? "deleted" : "changed"} elsewhere since this tab read it; ` +
        "your version is not on the branch yet.";
    row.append(text);
    for (const [choice, label, title] of [
      ["mine", "Keep mine", "Save this tab's version over the other one"],
      ["theirs", "Take theirs", "Replace this tab's version with the branch's"],
      ["both", "Keep both", "Keep the branch's version, and this tab's beside it as a -mine copy"]
    ]) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "btn";
      button.dataset.choice = choice;
      button.textContent = label;
      button.title = title;
      button.addEventListener("click", () => { resolveConflict(conflict.path, choice).catch(report); });
      row.append(button);
    }
    return row;
  }));
  bar.style.display = "flex";
}

/** This tab's copy of a file: the session's, or the disk's. */
async function localBytes(path) {
  if (branchMode()) return sessionRead(state.branchSession, path).catch(() => null);
  return guestLock.run(() => texFiles.maybeRead(guestRun, state.emulator, { path }));
}

/** Put bytes (or nothing, a removal) at a path in this tab's copy. */
async function writeLocal(path, bytes) {
  if (branchMode()) return writeLocalHeld(path, bytes);
  return guestLock.run(() => writeLocalHeld(path, bytes));
}

/** writeLocal() for a caller that holds the guest (or has no machine). */
async function writeLocalHeld(path, bytes) {
  await diskApply(bytes ? { writes: [{ path, bytes }] } : { removes: [path] });
  if (bytes) copies.put(path, bytes); else copies.drop(path);
  buffers.drop(path);
  pendingSaves.drop(path);
}

function settleOne(path) {
  const gen = state.project.dirty.snapshot().get(path);
  if (gen !== undefined) state.project.dirty.settle(new Map([[path, gen]]));
}

/** A free name beside a file: main-mine.tex, main-mine-2.tex... */
function mineName(path) {
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  const stem = dot > slash ? path.slice(0, dot) : path;
  const ext = dot > slash ? path.slice(dot) : "";
  for (let n = 1; ; n++) {
    const name = `${stem}-mine${n > 1 ? `-${n}` : ""}${ext}`;
    if (!state.files.includes(name)) return name;
  }
}

async function resolveConflict(path, choice) {
  const conflict = state.conflicts && state.conflicts.get(path);
  if (!conflict) return;
  if (path === state.currentFile && state.dirty) await guestLock.run(saveNow);
  const mine = conflict.ours === null ? null : await localBytes(path);
  if (choice === "mine") {
    const gen = state.project.dirty.snapshot().get(path) ?? 0;
    await pushProject({
      index: state.project.index, carried: new Map([[path, gen]]),
      writes: mine ? [{ path, bytes: mine }] : [], removes: mine ? [] : [path]
    }, { force: [path] });
    if (!state.conflicts.has(path)) log(`kept this tab's ${path} over the other version`, "ok");
    return;
  }
  // Theirs in place; for both, mine beside it first.
  if (choice === "both" && mine) {
    const copy = mineName(path);
    await writeLocal(copy, mine);
    state.project.dirty.mark(copy);
    log(`kept this tab's ${path} as ${copy}`, "ok");
  }
  const theirs = conflict.theirs === null ? null : await state.host.readObject(conflict.theirs);
  await writeLocal(path, theirs);
  if (conflict.theirs === null) state.project.index.delete(path);
  else state.project.index.set(path, conflict.theirs);
  settleOne(path);
  journalDrop(path);
  state.conflicts.delete(path);
  renderConflicts();
  await refreshFiles();
  if (path === state.currentFile) {
    if (theirs) await openFile(path); else await closeEditor();
  }
  log(`took the branch's ${path}${conflict.theirs === null ? " (deleted there)" : ""}`, "ok");
  scheduleSync();
}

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
  } else if (state.leaseWait) {
    // Another tab holds the branch: a sync from here would be refused. What
    // this tab changed is only on its machine, so leaving is asked about.
    const owed = state.project && state.project.known ? owedPaths().length : 0;
    if ((owed || state.dirty || pendingSaves.size) &&
        !confirm(`${state.leaseWait.branch} is held by ${state.leaseWait.holder}, so this tab's changes ` +
                 "cannot be saved to the branch. Leaving loses them. Leave anyway?")) {
      return stay();
    }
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
  // Asked and answered above; the unload guard does not ask again.
  state.leaving = true;
  // Opened from the projects page, the URL names this branch, and a reload
  // would boot it again: go back to the list instead.
  if (new URLSearchParams(location.search).has("branch")) location.href = "./projects.html";
  else location.reload();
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
  // A branch the project lane made, its files and nothing else (a new
  // project opened without its machine): the machine is made on it, its
  // first commit carrying them (Machine.load()'s projectOnly). A branch of
  // anything else is still no machine to write chunks into.
  if (!entry && entries.length && entries.every((e) => e.path.startsWith(projectModule.PROJECT_PREFIX))) {
    return { ref, entries, manifest: null, projectOnly: true };
  }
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
/**
 * The TeX image's length: its HEAD, or -- an asset host carries the parts
 * alone, the raw image being 2.5 GB nobody needs to download -- the length
 * the parts' record names, when they are of this build and v86 can name them
 * from here (partsUrl() in src/tex/assets.js). Null when neither is there.
 */
async function imageLength(rawHead, imageRecord) {
  const raw = await rawHead;
  if (raw !== null) return raw;
  const meta = await imageRecord;
  const parts = meta && meta.parts;
  if (parts && parts.sha256 === meta.sha256 && Number.isInteger(parts.bytes) && parts.bytes > 0 &&
      Number.isInteger(parts.chunkSize) && parts.chunkSize > 0 && partsUrl(asset(IMAGE.parts), location.origin)) {
    return parts.bytes;
  }
  return null;
}

async function headLength(url) {
  try {
    const response = await fetch(new URL(url, location.href), { method: "HEAD" });
    if (!response.ok) return null;
    const length = Number(response.headers.get("content-length"));
    return Number.isInteger(length) && length > 0 ? length : null;
  } catch { return null; }
}

/**
 * The record build-image.mjs writes beside the served image, whose sha256 is
 * the image's identity. The length says a disk is there; the digest says
 * which disk, which is the part hydration needs: chunks belong to the build
 * they were written against. Null when the record cannot be read or names no
 * digest, which the caller treats as "cannot verify" rather than "matches".
 */
/**
 * The image's saved machine (IMAGE.state) as bytes, or null when it cannot
 * be fetched -- which a boot takes as no saved machine, and boots the kernel.
 */
async function fetchSavedState(record, signal) {
  try {
    // The file the record names (stateUrl()): each state its own address.
    const response = await fetch(asset(stateUrl(record)), { signal });
    return response.ok ? await response.arrayBuffer() : null;
  } catch { return null; }
}

/**
 * libv86.js, the emulator (357 KB): tex.html has it in its markup, and
 * editor.html loads it here, when a boot first needs it. A classic script
 * ahead of the page's modules, it held them back by its download on every
 * open, though the editor opens most projects without their machine.
 */
let v86Script = null;
function loadV86() {
  if (typeof V86 !== "undefined") return Promise.resolve();
  return v86Script ??= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = new URL("../vendor/v86/libv86.js", import.meta.url).href;
    script.onload = () => resolve();
    script.onerror = () => {
      v86Script = null;
      script.remove();
      reject(new Error("the emulator (vendor/v86/libv86.js) did not load"));
    };
    document.head.append(script);
  });
}

/** The v86 build this page runs (vendor/v86/VERSION), or null. */
async function servedV86Version() {
  try {
    const response = await fetch(new URL(IMAGE.v86Version, location.href));
    return response.ok ? (await response.text()).trim() : null;
  } catch { return null; }
}

async function servedImageMeta() {
  try {
    // Asked again every time (a 304 when it has not changed): the asset host
    // serves it as immutable for a year, and a browser holding the old record
    // never learnt of a new saved machine.
    const response = await fetch(asset(IMAGE.meta), { cache: "no-cache" });
    if (!response.ok) return null;
    const meta = await response.json();
    return typeof meta.sha256 === "string" && meta.sha256 ? meta : null;
  } catch { return null; }
}

// --- guest console ---------------------------------------------------------------

function wireSerial() {
  if (!state.terminal) state.terminal = new Terminal($("term"));
  // The Boot log tab is a second reader on the same byte stream: the terminal
  // resolves the escapes and hands over each completed line.
  state.terminal.onLine = (text) => { if (panel.bootCapturing) appendBootLog(text); };
  state.emulator.add_listener("serial0-output-byte", (byte) => {
    // A failed boot destroys its emulator and clears the terminal; a byte
    // that still arrives from it must not throw in this listener.
    if (state.terminal) state.terminal.writeByte(byte);
    for (const wake of consoleWatchers) wake();
  });
}

function waitForPrompt(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    (function poll() {
      if (state.terminal && fsModule.atPrompt(state.terminal.tail)) return resolve();
      if (Date.now() > deadline) return reject(new Error("no shell prompt appeared"));
      setTimeout(poll, 50);
    })();
  });
}

// Who wants to hear that the console moved: the runner, which otherwise
// sleeps out its poll interval after a command has already finished.
const consoleWatchers = new Set();

// One command at a time: a debounced save and a compile both wait on markers
// from the same console, and two runs in flight would each be satisfied by the
// other's marker.
const guestRun = serialize(makeRunner({
  onOutput: (wake) => { consoleWatchers.add(wake); return () => consoleWatchers.delete(wake); },
  send: (text) => {
    if (!state.emulator || !state.terminal) throw new Error("no guest is running");
    state.emulator.serial0_send(text);
  },
  tail: () => (state.terminal ? state.terminal.tail : ""),
  reset: () => { if (state.terminal) state.terminal.resetTail(); },
  // A command the stopped machine never answered fails, not the next machine's boot (stopMachine()).
  guest: () => state.emulator
}));

// One operation at a time, over and above one command at a time: a compile,
// a sync, a terminal command, an upload and a debounced save each take the
// guest for all of their commands. Inside a held section only the unlocked
// helpers are called (saveNow, commitProject) -- the lock does not nest.
const guestLock = exclusive();

/**
 * The chroot mounts (proc, sys, dev) are kernel state, not disk state. Sync
 * takes them down, and the next compile needs them back; this puts them back,
 * idempotently, and is also what a fresh session calls before its first use.
 *
 * The first call is the whole bootstrap: is a distribution there, which, does
 * apk run inside it. Later ones only remount -- a sync took the mounts down,
 * not the distribution -- which spared every compile after a sync the release
 * check and a chroot spawn for an `apk --version` nobody reads. The release
 * boot read with the mount (`state.release`) answers the first two for any
 * first caller; probeMachine() asks the third with its other questions.
 */
async function ensureChroot({ installed = typeof state.release === "string" ? state.release : undefined } = {}) {
  if (state.chrootChecked) await alpineModule.prepare(guestRun);
  // Boot hands over the release it read, and asks whether apk runs later,
  // with its other questions (probeMachine()); anyone else gets the whole
  // bootstrap, apk check included.
  else await alpineModule.bootstrap(guestRun, { name: ROOTFS_NAME, installed, verify: installed === undefined });
  state.chrootChecked = true;
  state.chrootReady = true;
}

/**
 * The engine's first run in this machine, spent while nobody waits on it
 * (alpineModule.warmEngine: a cold pass was 2-2.5 times a warm one, and the
 * difference is execution, not the disk). Once per boot, with the compiler
 * the menu names. It holds the guest like any operation, so a sync cannot
 * take the chroot's mounts down under it; and a compile or a terminal command
 * asked for meanwhile stops it rather than waiting it out (stopWarmup): the
 * stop lands as Ctrl+C, the tmpfs comes down, and what had warmed by then
 * stays warm.
 */
async function warmEngine() {
  if (engineKind() === "wasm" || !state.provisioned) return;
  const token = { requested: false };
  state.warmToken = token;
  let release = null;
  try {
    release = await guestLock.acquire();
    if (token.requested) return;
    if (!state.chrootReady) await ensureChroot();
    const compiler = COMPILERS[$("compiler").value] ? $("compiler").value : DEFAULT_COMPILER;
    if (state.engines && !state.engines.has(compiler)) return;
    const { ran, code, ms } = await alpineModule.warmEngine(cancellable(guestRun, token), {
      command: COMPILERS[compiler].command, cleanup: guestRun
    });
    if (ran && code === 0) log(`${compiler} warmed up in ${(ms / 1000).toFixed(1)} s; the first compile runs warm`);
    await ensureBase(compiler, cancellable(guestRun, token));
  } catch (err) {
    if (!err.cancelled) log(`the engine warm-up did not run: ${err.message}`, "warn");
  } finally {
    release?.();
    if (state.warmToken === token) state.warmToken = null;
  }
}

/**
 * The stock format for a compiler, copied uncompressed into memory once a
 * session (src/tex/preamble.js plainBase(): a third of every pass's start-up
 * was inflating it). Background work, run with the warm-up's token.
 */
async function ensureBase(compiler, run) {
  if (state.baseFormats.has(compiler) || !Object.hasOwn(preambleModule.FORMAT_ENGINES, compiler)) return;
  const base = await preambleModule.plainBase(run, { compiler });
  if (base) state.baseFormats.set(compiler, base);
}

/** The uncompressed stock format a compile can load, or null. Called with the guest held. */
async function usableBase(compiler) {
  const base = state.baseFormats.get(compiler);
  if (!base) return null;
  try {
    if (await preambleModule.baseUsable(guestRun, base)) return base.path;
  } catch { /* the stock format, compressed, as before */ }
  state.baseFormats.delete(compiler);
  return null;
}

/**
 * A user is waiting for the guest: background work -- the engine warm-up,
 * a preamble dump -- gives way. Both share the one token.
 */
function stopWarmup() {
  if (state.warmToken) state.warmToken.requested = true;
}

/**
 * Dump a job's preamble into a format, in the background after a compile
 * (src/tex/preamble.js): on fqdoa the preamble was 32 s of a 121 s pass, and
 * every pass that loads the format skips it. Like the warm-up it holds the
 * guest, so no save or sync changes a source between the dump reading it and
 * the signature recording it, and a compile or a terminal command stops it.
 * A preamble that cannot be dumped is not tried again this session.
 */
async function buildPreamble({ job, compiler }) {
  if (engineKind() === "wasm" || !preambleModule.formatEligible({ job, compiler })) return;
  const token = { requested: false };
  state.warmToken = token;
  let release = null;
  try {
    release = await guestLock.acquire();
    if (token.requested) return;
    if (!state.chrootReady) await ensureChroot();
    await ensureBase(compiler, cancellable(guestRun, token));
    const source = await readProjectFile(`${job}.tex`);
    const text = preambleModule.preambleOf(new TextDecoder().decode(source));
    const key = `${compiler}\n${text}`;
    if (!text || state.preambleRefused.has(key)) return;
    // A preamble whose format failed a pass in an earlier session fails the
    // same way now (src/tex/preamble.js): not dumped again.
    const kept = formatStore ? await formatStore.get(formatKey(job, compiler)).catch(() => null) : null;
    if (kept && kept.refused && kept.text === text) {
      state.preambleRefused.add(key);
      return;
    }
    const held = state.preamble;
    // Held and still good: nothing to do. A file the preamble reads that
    // changed since (a macros file, the project's own class) is a new dump.
    if (held && held.job === job && held.compiler === compiler && held.text === text &&
        await preambleModule.inputSignature(guestRun, held.inputs) === held.signature) return;
    // One format at a time: the tmpfs is memory, and a changed preamble's old
    // dump is never loaded again.
    if (held) {
      state.preamble = null;
      await alpineModule.inside(guestRun, `rm -f ${held.path}.*`).catch(() => {});
    }
    const name = `pre-${Date.now().toString(36)}`;
    const built = await preambleModule.buildFormat(cancellable(guestRun, token), state.emulator, {
      job, compiler, name, cleanup: guestRun
    });
    if (!built.ok) {
      state.preambleRefused.add(key);
      log(`the preamble of ${job}.tex could not be dumped as a format; compiles read it as before`, "warn");
      return;
    }
    const signature = await preambleModule.inputSignature(guestRun, built.inputs);
    if (!signature) return;
    // `kept`: whether the browser has it, which waits for a compile to have
    // loaded it cleanly (keepPreamble()).
    state.preamble = {
      job, compiler, text, path: built.path, inputs: built.inputs, signature,
      files: built.files, ms: built.ms, kept: false
    };
    log(`the preamble of ${job}.tex is a format now (${(built.ms / 1000).toFixed(1)} s); ` +
        "later passes load it instead of reading the preamble", "ok");
  } catch (err) {
    if (!err.cancelled) log(`the preamble dump did not run: ${err.message}`, "warn");
  } finally {
    release?.();
    if (state.warmToken === token) state.warmToken = null;
  }
}

/**
 * The format a compile of this job can load, or null. Only the one built from
 * this job's present preamble, for this compiler, with every project file the
 * dump read unchanged, and still in its tmpfs -- or, when this session has
 * none, one this browser kept from an earlier session (restorePreamble()).
 * Called with the guest held.
 */
async function usablePreamble(job, compiler) {
  try {
    const source = await readProjectFile(`${job}.tex`);
    const text = preambleModule.preambleOf(new TextDecoder().decode(source));
    if (!text || state.preambleRefused.has(`${compiler}\n${text}`)) return null;
    const held = state.preamble;
    if (held && held.job === job && held.compiler === compiler && held.text === text &&
        await preambleModule.formatPresent(guestRun, held.path)) {
      return await preambleModule.inputSignature(guestRun, held.inputs) === held.signature ? held.path : null;
    }
    const restored = await restorePreamble(job, compiler, text);
    return restored ? restored.path : null;
  } catch {
    return null;
  }
}

/**
 * A document's key among the kept formats: host, repository, branch, job and
 * compiler, and the way the format was dumped. Formats dumped before HOLD
 * (src/tex/preamble.js) crash on a shading they lost, a preamble refused for
 * a colour stack is no longer one to refuse, and a digest from then may name
 * a PDF such a crash left: a new number leaves all three behind.
 */
function formatKey(job, compiler) {
  return `${formatScope()}\n${job}\n${compiler}\n2`;
}

/** The project this tab has open, as this browser's kept formats and compiles name it. */
function formatScope() {
  const host = state.host;
  return `${host.endpoint}/${host.owner}/${host.repo}#${currentBranch()}`;
}

/**
 * The digest each document's last digested machine compile left
 * (src/tex/compile.js upToDate()), kept by this browser under its format
 * key, the newest UP_TO_DATE_KEEP. A digest only names what the disk must
 * match: one from another session or tab costs a question, and never shows
 * a PDF the files do not match.
 */
const UP_TO_DATE_KEY = "tex.upToDate";
const UP_TO_DATE_KEEP = 32;

function keptDigest(key) {
  try { return (JSON.parse(localStorage.getItem(UP_TO_DATE_KEY)) || {})[key]?.digest || null; } catch { return null; }
}

function keepDigest(key, digest) {
  try {
    const records = JSON.parse(localStorage.getItem(UP_TO_DATE_KEY)) || {};
    if (!digest && !records[key]) return;
    if (digest) records[key] = { digest, at: Date.now() };
    else delete records[key];
    const newest = Object.entries(records).sort((a, b) => b[1].at - a[1].at).slice(0, UP_TO_DATE_KEEP);
    localStorage.setItem(UP_TO_DATE_KEY, JSON.stringify(Object.fromEntries(newest)));
  } catch { /* ignore */ }
}

/**
 * Bring back the format an earlier session dumped for this preamble, when
 * this browser kept it and everything its dump read is unchanged on this
 * machine (src/tex/preamble.js restoreFormat()). It then is this session's.
 */
async function restorePreamble(job, compiler, text) {
  if (!formatStore || !state.host || !state.machine) return null;
  const key = formatKey(job, compiler);
  let record = null;
  try { record = await formatStore.get(key); } catch { return null; }
  if (!record || record.refused || record.text !== text) return null;
  const name = `pre-${Date.now().toString(36)}`;
  const restored = await preambleModule.restoreFormat(guestRun, state.emulator, record, { name });
  if (!restored.ok) {
    if (restored.stale) {
      formatStore.delete(key).catch(() => {});
      log(`the preamble format this browser kept for ${job}.tex no longer matches the files it was built from; ` +
          "it is dumped again after this compile");
    }
    return null;
  }
  const signature = await preambleModule.inputSignature(guestRun, record.inputs);
  if (!signature) return null;
  if (state.preamble) await alpineModule.inside(guestRun, `rm -f ${state.preamble.path}.*`).catch(() => {});
  state.preamble = {
    job, compiler, text, path: restored.path, inputs: record.inputs, signature,
    files: record.files, ms: record.ms, kept: true
  };
  log(`the preamble format of ${job}.tex is back from an earlier session (${(restored.ms / 1000).toFixed(1)} s); ` +
      "this compile loads it", "ok");
  return state.preamble;
}

/**
 * Keep this session's format in the browser for later ones, once a compile
 * has loaded it cleanly -- a format kept before that could be one that fails
 * every pass, brought back to fail again -- and when its dump took long
 * enough to be worth bringing back (KEEP_FORMAT_MS). Either way its gzip
 * leaves the tmpfs. In the background after the compile, holding the guest
 * for the second or so the gzip takes to cross the share.
 */
async function keepPreamble({ job, compiler }) {
  const held = state.preamble;
  if (!held || held.kept || held.job !== job || held.compiler !== compiler) return;
  let release = null;
  try {
    release = await guestLock.acquire();
    if (state.preamble !== held || held.kept) return;
    held.kept = true;
    const bytes = await preambleModule.compressedFormat(guestRun, state.emulator, held.path.split("/").pop());
    if (!formatStore || !bytes || held.ms < KEEP_FORMAT_MS) return;
    const signature = await preambleModule.filesSignature(guestRun, state.emulator, held.files);
    if (!signature) return;
    // The browser's store needs no guest: a compile asked for meanwhile does not wait on it.
    release();
    await formatStore.put({
      key: formatKey(job, compiler), text: held.text, inputs: held.inputs, files: held.files,
      signature, bytes, ms: held.ms, savedAt: Date.now()
    });
    log(`the preamble format of ${job}.tex is kept in this browser (${(bytes.length / 1048576).toFixed(1)} MB), ` +
        "so a later session's first compile loads it too");
  } catch { /* a hint: the next session dumps again */ } finally {
    release?.();
  }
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
/** The engine programs the compiler menu names, from COMPILERS: the one list. */
const ENGINE_PROGRAMS = [...new Set(Object.values(COMPILERS).map((spec) => spec.command.split(" ")[0]))].join(" ");

/** The menu's names whose engine program a probe found. */
function enginesFound(programs) {
  return new Set(Object.entries(COMPILERS)
    .filter(([, spec]) => programs.has(spec.command.split(" ")[0])).map(([name]) => name));
}

async function probeCompilers() {
  try {
    const { output } = await alpineModule.inside(
      guestRun,
      `for e in ${ENGINE_PROGRAMS}; do command -v $e >/dev/null 2>&1 && echo $e; done`
    );
    applyEngines(enginesFound(new Set(output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))));
  } catch {
    // A hint for the menu, not a promise: a failed probe leaves every option
    // selectable, and a compile's own "not installed" error does the talking.
  }
}

/**
 * The compiler menu, told which engines the machine carries. Only while it
 * shows the machine's names: the probe answers after boot, when the menu may
 * be the WASM lane's, whose BusyTeX engines have nothing to do with what the
 * machine has installed -- they were greyed out by it, and a machine without
 * XeTeX set the WASM choice back to pdfLaTeX. showCompiler() applies the
 * answer when the machine's menu comes back.
 */
function applyEngines(engines) {
  state.engines = engines;
  if (compilerLane !== "machine") return;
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
}

/**
 * What the machine can run, asked once a session after its boot, in one
 * chroot: whether apk runs inside the distribution (bootstrap()'s closing
 * check, which the boot leaves out), whether TeX does (hasTexlive()), and
 * which of the four engines it carries (probeCompilers()). They were three
 * chroots, each a program's first start in the session, on the boot's path:
 * 2.8 s of a 5.5 s boot in the smoke test. Nothing before a compile needs
 * the answers, and a compile that comes first asks its own (runCompile()).
 * The answers' words sit in variables, so the echoed command cannot read as
 * one. A disk whose apk will not run boots and says so; it used to fail the
 * boot, though only an install needs apk.
 */
async function probeMachine() {
  let release = null;
  try {
    release = await guestLock.acquire();
    // The chroot's mounts, which boot leaves to here (and which a compile
    // clicked first, waiting on this lock, then finds up).
    if (!state.chrootReady) await ensureChroot();
    const started = performance.now();
    const { output } = await alpineModule.inside(
      guestRun,
      'a=apk t=tex; apk --version >/dev/null 2>&1 && echo "$a:ok"; pdflatex --version >/dev/null 2>&1 && echo "$t:ok"; ' +
      `for e in ${ENGINE_PROGRAMS}; do command -v $e >/dev/null 2>&1 && echo "engine:$e"; done`
    );
    const answers = output.split(/\r?\n/).map((line) => line.trim());
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    if (!answers.includes("apk:ok")) {
      log("apk does not run inside the distribution on this disk; installing a package will fail", "warn");
    }
    state.provisioned = answers.includes("tex:ok");
    if (state.provisioned) {
      log(`this machine already carries TeX (asked in ${seconds} s, after the boot)`, "ok");
      applyEngines(enginesFound(new Set(answers.filter((line) => /^engine:\w+$/.test(line)).map((line) => line.slice("engine:".length)))));
    } else {
      enable(["provision"], true);
    }
  } catch (err) {
    log(`what this machine can run could not be asked (${err.message}); a compile asks again`, "warn");
  } finally {
    release?.();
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
  // The install is many guest commands, and a sync between them would take
  // the chroot's mounts down (releaseChrootMounts) or capture a half-installed
  // disk. It holds the guest like every other multi-command operation; a
  // compile or sync asked for meanwhile waits its turn.
  stopWarmup();
  await guestLock.run(async () => {
    try {
      status("Fetching the rootfs…", "idle");
      const rootfs = await fetchArrayBuffer(ROOTFS_URL);
      await state.emulator.create_file(ROOTFS_NAME, new Uint8Array(rootfs));
      log("rootfs staged into the share");

      const unpacked = await alpineModule.bootstrap(guestRun, {
        name: ROOTFS_NAME,
        onStep: (s) => {
          if (s.type === "unpacking") log("unpacking Alpine onto the disk");
          if (s.type === "retrying") log("the first extraction failed; unpacking again from the start", "warn");
          if (s.type === "ready") log(`apk is up (${s.apk})`, "ok");
        }
      });
      // The disk has a distribution now, its chroot prepared.
      state.release = unpacked.release;
      state.chrootChecked = true;
      state.chrootReady = true;

      status("Fetching the TeX packages…", "idle");
      const manifest = await (await fetch(asset(PROFILE.manifestUrl))).json();
      const files = manifest.packages.map((p) => p.file);
      let fetched = 0;
      for (const pkg of manifest.packages) {
        const bytes = await fetchArrayBuffer(asset(PROFILE.packagesUrl) + pkg.file);
        await state.emulator.create_file(pkg.file, new Uint8Array(bytes));
        if (++fetched % 10 === 0) status(`Fetched ${fetched} of ${plural(files.length, "package")}.`, "idle");
      }
      log(`${plural(files.length, "package")} staged (${(manifest.compressedBytes / 1048576).toFixed(0)} MB)`);

      status("Installing TeX: the first install takes about 45 minutes.", "warn");
      await alpineModule.installPackages(guestRun, {
        names: files,
        onStep: (s) => {
          if (s.type === "installing") log(`apk is installing ${plural(s.count, "package")}; this is the long part`, "warn");
          if (s.type === "installed") log(`${plural(s.added.length, "package")} installed`, "ok");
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
  }).catch((err) => {
    // The lock itself failed (it does not reject for the work above, which
    // catches its own errors). Say so rather than leaving Install disabled.
    report(err);
    enable(["provision"], true);
  });
});

async function fetchArrayBuffer(url, { mirror = false } = {}) {
  const response = await (mirror ? mirrorFetch(url) : fetch(url));
  if (!response.ok) {
    const hint =
      /spikes\/tex\/tlnet\/archive\//.test(url)
        ? "The TeX Live archive cache is generated: run node spikes/tex/tlnet.mjs."
        : /spikes\/tex\/tlnet\//.test(url)
          ? "The TeX Live index and archive cache are generated: run node spikes/tex/tlnet.mjs."
          : /spikes\/tex/.test(url)
            ? "The TeX packages live in spikes/tex, which is generated: run node spikes/tex/prepare.mjs " +
              "or node spikes/tex/tlnet.mjs."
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
  ".cm-searchMatch": { backgroundColor: "var(--warn-soft)" },
  // The completion popup, in the page's palette. The base theme marks the
  // selected option with "&light .cm-tooltip-autocomplete ul li[aria-selected]"
  // (a saturated blue); one class more is what lets --accent-soft win, the
  // same move as the selection rule above.
  ".cm-tooltip": { backgroundColor: "var(--surface)", color: "var(--ink)", border: "1px solid var(--rule)" },
  "&.cm-editor .cm-tooltip-autocomplete ul li[aria-selected]":
    { backgroundColor: "var(--accent-soft)", color: "var(--ink)" },
  ".cm-tooltip-autocomplete ul li": { padding: "1px 8px" },
  ".cm-completionDetail": { color: "var(--ink-3)", marginLeft: "10px", fontStyle: "normal" },
  ".cm-completionInfo": { maxWidth: "360px", padding: "4px 8px", color: "var(--ink-2)" }
};
const editorThemeDark = EditorView.theme(editorThemeSpec, { dark: true });
const editorThemeLight = EditorView.theme(editorThemeSpec, { dark: false });
const themeCompartment = new Compartment();

const editorTheme = () => (themeMode() === "dark" ? editorThemeDark : editorThemeLight);

/** Every edit bumps it; a save may only call the buffer clean at its own revision. */
const saveGate = new SaveGate();

/**
 * One editor state per open file. The view is shared, but a state carries the
 * file's undo history, selection and diagnostics, so swapping states rather
 * than swapping text keeps Ctrl+Z inside the file it was typed in.
 */
const buffers = new Buffers({ textOf: (s) => s.doc.toString() });
// What the page last read or wrote of each file, for opening one while the
// guest is busy (editing.js FileCopies).
const copies = new FileCopies();
// Edits a queued save could not put on the disk, kept until a later save or
// the project lane carries them (editing.js PendingSaves).
const pendingSaves = new PendingSaves();
// Files an edit is queued behind the guest lock for (a leave taken while the
// machine was busy), waiting to be written. Tracked so the close-tab guard
// knows an unsaved write is owed even though the editor's dirty flag is clear.
const queuedLeaveWrites = new Set();

/**
 * Spellchecking is the browser's: there is no dictionary on the disk or in
 * the page. What the page adds is the part a browser cannot know -- which
 * text is not prose. Command names, label and citation keys, environment
 * names, math and comments get spellcheck="false" spans (src/tex/assist.js
 * nonProse), drawn only over the visible lines, so \documentclass and
 * knuth84 are not underlined while a misspelt word in a caption is.
 */
const spellCompartment = new Compartment();
const notProse = Decoration.mark({ attributes: { spellcheck: "false" } });
const nonProsePlugin = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = this.build(view); }
  update(update) {
    if (update.docChanged || update.viewportChanged) this.decorations = this.build(update.view);
  }
  build(view) {
    const builder = new RangeSetBuilder();
    let last = 0;
    for (const { from, to } of view.visibleRanges) {
      // Whole lines, so a command or a formula is never cut at the edge.
      const start = Math.max(view.state.doc.lineAt(from).from, last);
      const end = view.state.doc.lineAt(to).to;
      if (end <= start) continue;
      for (const [a, b] of nonProse(view.state.sliceDoc(start, end))) builder.add(start + a, start + b, notProse);
      last = end;
    }
    return builder.finish();
  }
}, { decorations: (plugin) => plugin.decorations });

let spellOn = false;
try { spellOn = localStorage.getItem("tex.spellcheck") === "1"; } catch { /* ignore */ }
const spellExtension = () => spellOn
  ? [EditorView.contentAttributes.of({ spellcheck: "true", autocorrect: "off", autocapitalize: "off" }), nonProsePlugin]
  : [EditorView.contentAttributes.of({ spellcheck: "false" })];

/**
 * Long lines wrap at the pane's edge, as Overleaf's do: a paragraph of LaTeX
 * is one line, and unwrapped it ran off the side of a half-width pane. On by
 * default and kept per browser, like spellcheck.
 */
const wrapCompartment = new Compartment();
// What the editor page adds to the editor (its review highlights,
// app/review.js; the shell's keys, Format document), handed over as
// "rrd-editor-extensions": every file's state takes it, kept or fresh,
// through reconfigureEditor(). Each sender's list is its own (`source`):
// one list for all, the last sender's replaced the others'.
const shellCompartment = new Compartment();
let shellExtensions = [];
const shellSources = new Map();
document.addEventListener("rrd-editor-extensions", (event) => {
  const { source = "review", extensions = [] } = event.detail || {};
  shellSources.set(source, extensions);
  shellExtensions = [...shellSources.values()].flat();
  reconfigureEditor();
});
let wrapOn = true;
try { wrapOn = localStorage.getItem("tex.wrap") !== "0"; } catch { /* ignore */ }
const wrapExtension = () => (wrapOn ? EditorView.lineWrapping : []);

/**
 * What the fold gutter folds: an environment from its \begin to its \end, a
 * section to the next heading of its level (src/tex/assist.js foldEnd()).
 * The legacy stex mode knows no structure of its own to fold by.
 */
const latexFolding = foldService.of((state, lineStart) => {
  const line = state.doc.lineAt(lineStart);
  const end = foldEnd((n) => state.doc.line(n).text, state.doc.lines, line.number);
  return end === null ? null : { from: line.to, to: state.doc.line(end).to };
});

/**
 * Ctrl+B and Ctrl+I, as Overleaf binds them: each selection wrapped in
 * \textbf or \textit, or unwrapped when it already is (assist.js
 * toggleWrap()). Bound ahead of the default keymap, where Mod-i selects the
 * enclosing syntax node -- of little use in a language with no syntax tree.
 */
function wrapSelection(command) {
  return (target) => {
    const { state: st } = target;
    if (st.readOnly) return false;
    const slice = (a, b) => st.sliceDoc(a, b);
    target.dispatch(st.update(st.changeByRange((range) => {
      const answer = toggleWrap(slice, st.doc.length, range.from, range.to, command);
      const changes = st.changes(answer.changes);
      return { changes, range: EditorSelection.range(answer.anchor, answer.head) };
    }), { scrollIntoView: true, userEvent: "input" }));
    return true;
  };
}

const editorExtensions = [
  lineNumbers(), foldGutter({ openText: "▾", closedText: "▸" }), latexFolding,
  drawSelection(), history(), highlightActiveLine(),
  highlightSelectionMatches(), closeBrackets(), bracketMatching(),
  autocompletion({ override: [texCompletions], icons: false }),
  keymap.of([
    { key: "Mod-Enter", run: () => { runCompile(); return true; } },
    { key: "Mod-s", run: () => { whenSaveable(saveNow).catch(report); return true; } },
    { key: "Mod-b", run: wrapSelection("textbf") },
    { key: "Mod-i", run: wrapSelection("textit") },
    ...closeBracketsKeymap, ...completionKeymap, ...defaultKeymap, ...historyKeymap, ...searchKeymap,
    // Ctrl+Shift+[ and ] fold and unfold; F8 steps through the compile's problems.
    ...foldKeymap, ...lintKeymap, indentWithTab
  ]),
  texLanguage, syntaxHighlighting(texHighlight),
  lintGutter(),
  themeCompartment.of(editorTheme()),
  spellCompartment.of(spellExtension()),
  wrapCompartment.of(wrapExtension()),
  shellCompartment.of([]),
  // No edit while the machine stops (stopMachine()): its disk has been
  // synced, and a keystroke now would reach neither it nor the session.
  EditorState.changeFilter.of(() => !state.machineStopping),
  placeholder("Connect, boot, and the project appears here."),
  EditorView.updateListener.of((update) => {
    // Another writer's version put into the open file (showIncoming()) is
    // what the disk already holds, not an edit of the reader's.
    if (update.docChanged && update.transactions.every((tr) => tr.annotation(remoteChange))) return;
    if (update.docChanged) {
      saveGate.edit();
      planner.activity();
      state.dirty = true;
      $("savestate").textContent = "editing…";
      scheduleSave();
      scheduleOutline();
    } else if (update.selectionSet) {
      markCurrentSection();
    }
  })
];

/**
 * Bring a kept or fresh editor state up to the page's settings. A state
 * remembers the theme and the spellcheck choice it was made under, and the
 * reader may have changed either since.
 */
function reconfigureEditor() {
  view.dispatch({ effects: [
    themeCompartment.reconfigure(editorTheme()),
    spellCompartment.reconfigure(spellExtension()),
    wrapCompartment.reconfigure(wrapExtension()),
    shellCompartment.reconfigure(shellExtensions)
  ] });
}

const view = new EditorView({
  parent: $("editor"),
  state: EditorState.create({ doc: "", extensions: editorExtensions })
});
// This module's imports can still be loading when the editor page's shell
// runs (a module with a top-level await below it puts this one after the
// next script), and an "rrd-editor-extensions" sent before the listener
// above was heard by no one: Visual and Format document's keys never reached
// the editor, while Review, which hands over again on "rrd-session", did.
// Senders hand over again when this says the editor is here.
document.dispatchEvent(new CustomEvent("rrd-editor-ready"));

function applyTheme() {
  const mode = themeMode();
  if (theme.choice) document.documentElement.dataset.theme = mode;
  else delete document.documentElement.dataset.theme;
  const button = $("theme");
  button.textContent = mode === "dark" ? "light theme" : "dark theme";
  button.title = theme.choice
    ? `The ${mode} theme, chosen here. Click to switch back.`
    : `Following the system, currently ${mode}. Clicking chooses explicitly.`;
  view.dispatch({ effects: themeCompartment.reconfigure(editorTheme()) });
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
  state.saveTimer = setTimeout(() => {
    whenSaveable(async () => {
      const wrote = await saveNow();
      // The check reads what was just written, in the same hold of the guest.
      if (wrote && lintOn() && state.booted) await lintFile(state.currentFile).catch(() => {});
      return wrote;
    }).then((wrote) => { if (wrote) autoCompileAfterSave(); }).catch(report);
  }, SAVE_DEBOUNCE_MS);
}

/**
 * Run a save when it can write. Without the machine nothing stands between
 * the page and its copy of the files, so it runs now: queued behind a compile
 * in the tab, half a minute of a thesis, the edits typed meanwhile were in
 * the editor alone, neither synced nor kept by the journal, and a tab that
 * died took them. On the machine the write waits for the guest as ever, a
 * compile's passes included, but the journal has the text at once.
 */
function whenSaveable(save) {
  if (branchMode()) return save();
  if (guestLock.busy && state.currentFile && state.dirty && !state.previewing) {
    journalRecord(state.currentFile, toBytes(view.state.doc.toString()));
  }
  return guestLock.run(save);
}

/**
 * Write the open buffer to the disk. Unlocked: callers that hold the guest
 * call it directly, everyone else through guestLock.
 *
 * The write takes a few console round trips, and typing does not stop for
 * it. The buffer is clean afterwards only if nothing was typed since the text
 * was read; otherwise those keystrokes are not on the disk and another save
 * is owed -- marking them saved is how they used to be lost.
 */
async function saveNow() {
  if (!state.currentFile || !state.dirty || state.previewing) return;
  const file = state.currentFile;
  const token = saveGate.begin();
  const bytes = toBytes(view.state.doc.toString());
  journalRecord(file, bytes);
  // Without the machine, the session's copy is the disk.
  if (branchMode()) await diskApply({ writes: [{ path: file, bytes }] });
  else await texFiles.write(guestRun, state.emulator, { path: file, bytes });
  copies.put(file, bytes);
  // This write is the newest text for the file, so an earlier queued save
  // that never landed is superseded.
  pendingSaves.drop(file);
  if (state.project) state.project.dirty.mark(file);
  if (state.currentFile === file && saveGate.clean(token)) {
    state.dirty = false;
    $("savestate").textContent = "saved";
  } else if (state.currentFile === file) {
    scheduleSave();
  }
  scheduleSync();
  return true;
}

/**
 * Something changed on the disk. The planner (src/tex/syncplan.js) commits
 * the project lane after the short debounce and the machine lane once the
 * page has been idle, or when the tab is hidden -- not both lanes after every
 * pause in typing, which was two commits and a chroot remount each time.
 */
function scheduleSync() {
  planner.changed();
}

const planner = new SyncPlanner({
  projectDelayMs: SYNC_DEBOUNCE_MS,
  // A tab that no longer holds the lease starts no syncs of its own; the
  // Sync button still says why if pressed.
  run: (kind) => {
    if (!state.syncable) return;
    // A background sync that fails has lost nothing -- the dirty set is
    // kept -- and the planner tries again after the next idle stretch, so it
    // is a warning, not an ERROR the user must act on. Sync still reports.
    doSync({ autosave: true, lane: kind }).catch((err) => {
      planner.failed();
      log(`autosave did not reach the branch: ${err.message}. Nothing is lost; ` +
          "it is tried again after the next idle stretch, or press Sync", "warn");
      status("Autosave did not reach the branch; it will try again.", "warn");
    });
  },
  // A branch session's branch exists: only an existing machine's opens that way.
  branchExists: () => !!(state.machine && state.machine.head) || branchMode(),
  leaseVouched: () => !!(state.keeper && state.keeper.holds())
});

// The moment a tab is likeliest to be closed: settle the machine lane now.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden" && state.syncable) planner.hidden();
});

function report(err) { log("ERROR: " + err.message, "bad"); status(err.message, "bad"); }

// --- the browser's copy of unsynced edits ------------------------------------------

/**
 * Where this session's edits are journaled: the branch, on its host and
 * repository. Null when there is no journal or no branch.
 */
function journalScope() {
  if (!journal || !state.host || !currentBranch()) return null;
  const host = state.host;
  return `${host.endpoint}/${host.owner}/${host.repo}#${currentBranch()}`;
}

/**
 * A save's bytes, kept until a project commit carries them. Not for a tab
 * without the lease: its edits never reach the branch, and offering them to
 * the tab that holds it would hand one tab's work to another.
 */
function journalRecord(path, bytes) {
  if (!journal || !state.journalScope || !state.syncable) return;
  state.journaled.add(path);
  journal.record(state.journalScope, path, bytes).catch(() => {});
}

function journalDrop(path) {
  if (!journal || !state.journalScope) return;
  state.journaled.add(path);
  journal.drop(state.journalScope, path).catch(() => {});
}

/** A rename moves an entry: the bytes are owed under the new name now. */
function journalMove(from, to) {
  if (!journal || !state.journalScope) return;
  journalDrop(from);
  const bytes = pendingSaves.get(to) ?? copies.get(to);
  if (bytes) journalRecord(to, bytes);
}

/**
 * At boot, once the pull and the first scan are done: the edits an earlier
 * session of this browser saved on this branch that the disk does not hold
 * now -- the tab closed, crashed or was killed before either lane carried
 * them. They are offered, not applied (src/tex/journal.js says why). Called
 * with the guest held by the boot.
 */
async function offerJournal() {
  state.journalScope = journalScope();
  state.journaled = new Set();
  state.recoverable = [];
  $("recoverbar").hidden = true;
  if (!state.journalScope) return;
  try {
    const entries = await journal.entries(state.journalScope);
    if (!entries.length) return;
    const disk = new Map();
    const unknown = [];
    for (const { path } of entries) {
      const copy = copies.get(path);
      if (copy) disk.set(path, copy);
      else unknown.push(path);
    }
    if (unknown.length) {
      for (const [path, bytes] of await diskReadMany(unknown)) disk.set(path, bytes);
    }
    const offered = await journal.recover(state.journalScope, disk);
    if (!offered.length) return;
    state.recoverable = offered;
    const names = offered.map((entry) => entry.path);
    const when = new Date(Math.max(...offered.map((entry) => entry.at))).toLocaleString();
    $("recoverText").textContent =
      `${names.length === 1 ? "An edit" : `Edits to ${names.length} files`} this browser saved on this branch ` +
      `(last at ${when}) never reached it: ${names.join(", ")}. The tab closed before a sync carried ` +
      `${names.length === 1 ? "it" : "them"}.`;
    $("recoverbar").hidden = false;
    log(`project: ${names.join(", ")} ${names.length === 1 ? "has an edit" : "have edits"} this browser kept ` +
        "that neither the disk nor the branch has; Restore above the editor writes them back", "warn");
  } catch (err) {
    log(`the browser's copy of unsynced edits could not be read (${err.message})`, "warn");
  }
}

/** The offered entries still worth offering: a path saved since is newer. */
function takeRecoverable() {
  const offered = (state.recoverable || []).filter((entry) => !state.journaled.has(entry.path));
  $("recoverbar").hidden = true;
  state.recoverable = [];
  return offered;
}

$("recoverRestore").addEventListener("click", () => {
  const offered = takeRecoverable();
  if (!offered.length || !(state.booted || state.branchSession)) return;
  fileOp(async () => {
    // As one archive (files.js apply()), the way an upload reaches the disk.
    await diskApply({
      writes: offered.map((entry) => ({ path: entry.path, bytes: entry.bytes }))
    });
    for (const entry of offered) {
      if (state.project) state.project.dirty.mark(entry.path);
    }
    // The open file, if restored, reloads like one a compile rewrote; the
    // entries stay journaled until a project commit carries them.
    await reconcileOpenFile(await refreshFiles());
    // A session's copy changed under the open file: it shows the restored text.
    if (branchMode() && offered.some((entry) => entry.path === state.currentFile)) await branchOpen(state.currentFile);
    scheduleSync();
    log(`restored ${offered.map((entry) => entry.path).join(", ")} from this browser's copy; ` +
        "the next sync carries them", "ok");
  });
});

$("recoverDiscard").addEventListener("click", () => {
  const offered = takeRecoverable();
  for (const entry of offered) journal?.drop(state.journalScope, entry.path).catch(() => {});
  if (offered.length) log(`discarded this browser's copy of ${offered.map((entry) => entry.path).join(", ")}`);
});

/**
 * Re-read the project's file list, and with it what changed since the last
 * look. The editor's saves were the only writes the project lane used to
 * hear about; a compile (xref-*.tex, pdfa.xmpi) or a terminal command (mv,
 * sed -i, a script) changed files behind it, and those never reached the
 * branch. The scan names them, and they join the dirty set like a save.
 * The first scan of a session is the baseline: it marks nothing.
 *
 * @returns {Promise<{changed: string[], removed: string[]}>}
 */
async function refreshFiles() {
  // A branch session's files are its copy's; nothing on a disk changes behind it.
  if (branchMode()) {
    state.files = [...state.branchSession.files].sort();
    await resolveMain();
    renderTree();
    return { changed: [], removed: [] };
  }
  const now = await texFiles.scan(guestRun, state.emulator);
  let changes = { changed: [], removed: [] };
  if (state.scan && state.project) {
    changes = guestChanges(state.scan, now, { index: state.project.index });
    for (const path of [...changes.changed, ...changes.removed]) state.project.dirty.mark(path);
  }
  state.scan = now;
  copies.scanned(now);
  state.files = [...now.keys()].sort();
  noteOffBranch(state.files.filter((path) => !projectModule.isTreePath(path)));
  await resolveMain();
  renderTree();
  announceChanged(changes.changed);
  // Completion's index catches up in the background; nothing waits for it.
  refreshAssist();
  return changes;
}

/**
 * After an operation that may have rewritten files behind the editor, bring
 * the open file back in line. A clean buffer is reloaded (its undo survives
 * when the text is unchanged -- the kept state still matches). A dirty one is
 * left alone and the clash is said out loud: the next save would put the
 * editor's text over whatever the guest wrote.
 */
async function reconcileOpenFile({ changed, removed }) {
  const open = state.currentFile;
  if (!open) return;
  if (removed.includes(open)) {
    log(`${open} was removed on the machine`, "warn");
    await closeEditor();
    return;
  }
  if (!changed.includes(open)) return;
  if (state.dirty) {
    log(`${open} changed on the machine while it had unsaved edits here; ` +
        `saving will replace the machine's version`, "warn");
    return;
  }
  // The editor's own save shows up as a change too; one read tells the two
  // apart, and an unchanged text needs no reload (and no second scan).
  if (!state.previewing) {
    const bytes = await texFiles.maybeRead(guestRun, state.emulator, { path: open });
    if (bytes && !isBinary(open, bytes) && new TextDecoder().decode(bytes) === view.state.doc.toString()) return;
  }
  await openFile(open);
}

// --- the main document ------------------------------------------------------------

/** Per repository and branch: the setting is the project's, not the browser's. */
function mainKey() {
  // Before the boot (the glance) the branch is the form's, which the boot then takes.
  return `tex.main:${$("repo").value.trim()}:${state.machine ? state.machine.branch : $("branch").value.trim()}`;
}

/**
 * Settle the main document for the current file list. Sources are read only
 * when the choice would otherwise be a guess -- no saved choice, no main.tex,
 * several root .tex files -- and once settled the choice is kept for the
 * session, so a refresh does not read them again.
 */
async function resolveMain() {
  let saved = state.mainDoc;
  if (!saved) { try { saved = localStorage.getItem(mainKey()); } catch { /* ignore */ } }
  let documents = null;
  if (needsSources({ files: state.files, saved })) {
    documents = new Set();
    // Every candidate in one command (files.js readMany()), not two each.
    for (const [file, bytes] of await diskReadMany(mainCandidates(state.files))) {
      if (isDocument(new TextDecoder().decode(bytes))) documents.add(file);
    }
  }
  state.mainDoc = chooseMain({ files: state.files, saved, documents });
  renderMainSelect();
}

function renderMainSelect() {
  const select = $("mainDoc");
  select.innerHTML = "";
  const options = mainCandidates(state.files);
  if (!options.length) {
    const none = document.createElement("option");
    none.textContent = "no .tex at the root";
    none.disabled = true;
    select.appendChild(none);
    return;
  }
  for (const file of options) {
    const option = document.createElement("option");
    option.value = file;
    option.textContent = file;
    option.selected = file === state.mainDoc;
    select.appendChild(option);
  }
}

/** Choose the main document; an explicit choice is remembered for the branch. */
function setMain(file, { remember = true } = {}) {
  state.mainDoc = file;
  if (remember) { try { localStorage.setItem(mainKey(), file); } catch { /* ignore */ } }
  renderMainSelect();
}

$("mainDoc").addEventListener("change", () => {
  setMain($("mainDoc").value);
  log(`main document set to ${state.mainDoc}; Compile builds it whichever file is open`);
  status(`Main document: ${state.mainDoc}.`, "idle");
  showMainPdf().catch(report);
});

/**
 * The PDF pane follows the main document. Switched to another, it shows
 * that document's last compile this session -- its result, so Download,
 * Publish, SyncTeX and the diagnostics follow it -- else the PDF the
 * machine's disk holds for it, else says there is none yet. A compile
 * running is left alone: its answer is the next thing shown.
 */
async function showMainPdf() {
  if (state.compiling) return;
  let job;
  try { job = jobName(); } catch { return; }
  if (state.shownJob === job) return;
  state.shownJob = job;
  const kept = state.pdfs.get(job);
  if (kept) {
    state.lastResult = kept.result;
    state.synctexDoc = kept.result.synctex;
    pdfNotice(`The last compile of ${job}.tex, from ${kept.at.toLocaleTimeString()}; edits since then show once you compile.`);
    await showPdf(kept.result.pdf);
    showDiagnostics(kept.result.log, job, { pdf: !!kept.result.pdf });
    enable(["downloadPdf"], true);
    enable(["showInPdf"], !!state.synctexDoc);
    return;
  }
  // Download and Publish follow a compile of this document, which there is none of yet.
  state.lastResult = null;
  state.synctexDoc = null;
  enable(["downloadPdf", "showInPdf"], false);
  if (state.booted) {
    const outputs = await guestLock.run(() =>
      texFiles.readMany(guestRun, state.emulator, [`${job}.pdf`, `${job}.synctex.gz`]));
    if (state.compiling || state.shownJob !== job) return;
    const pdf = outputs.get(`${job}.pdf`);
    if (pdf) {
      const synctexBytes = outputs.get(`${job}.synctex.gz`);
      state.synctexDoc = synctexBytes ? await parseSynctex(synctexBytes).catch(() => null) : null;
      pdfNotice(`The PDF of ${job}.tex as the machine's last compile left it; edits since then show once you compile.`);
      await showPdf(pdf);
      enable(["showInPdf"], !!state.synctexDoc);
      return;
    }
  }
  pdfNotice(`No PDF of ${job}.tex yet: Compile builds it.`);
  await showPdf(null);
}

// --- file operations ----------------------------------------------------------------

/** A file operation holds the guest, like every other multi-command operation. */
/** Before the boot (the glance), a file operation has no disk to work on. */
function notYet() {
  if (state.booted || state.branchSession) return false;
  status("The machine is still starting; that works once it is up.", "idle");
  return true;
}

async function fileOp(fn) {
  const release = await guestLock.acquire();
  try { await fn(); } catch (err) { report(err); } finally { release(); }
}

/** An empty editor: what is shown when the open file is deleted. */
async function closeEditor() {
  state.currentFile = null;
  state.dirty = false;
  hidePreview();
  view.setState(EditorState.create({ doc: "", extensions: editorExtensions }));
  reconfigureEditor();
  renderOutline();
  $("savestate").textContent = "";
  termPlaceholder();
  renderTree();
  const next = state.mainDoc ?? state.files.find((f) => /\.tex$/i.test(f));
  if (next) await openFile(next);
}

async function newFile(folder = "") {
  if (notYet()) return;
  const input = prompt("New file: its path in the project (folders are created as needed)",
                       folder ? `${folder}/` : "");
  if (input === null) return;
  await fileOp(async () => {
    const path = checkNewPath(input, state.files);
    await diskCreate(path);
    if (state.project) state.project.dirty.mark(path);
    await refreshFiles();
    scheduleSync();
    log(`created ${path}`, "ok");
    await openFile(path);
  });
}

async function renamePath(path, { folder = false } = {}) {
  if (notYet()) return;
  const input = prompt(`Rename ${path}${folder ? "/" : ""} to:`, path);
  if (input === null || input.trim() === path) return;
  await fileOp(async () => {
    const to = checkNewPath(input, state.files);
    if (folder && to.startsWith(`${path}/`)) throw new Error("a folder cannot move inside itself");
    const moves = renames(state.files, path, to);
    if (!moves.length) throw new Error(`${path} is not in the project`);
    // The open file's unsaved text goes to the disk under its old name first;
    // the mv then carries it.
    if (state.dirty && moves.some(([from]) => from === state.currentFile)) await saveNow();
    await diskRename(path, to);
    let remembered = null;
    try { remembered = localStorage.getItem(mainKey()); } catch { /* ignore */ }
    for (const [from, next] of moves) {
      buffers.move(from, next);
      copies.move(from, next);
      pendingSaves.move(from, next);
      journalMove(from, next);
      if (state.project) { state.project.dirty.mark(from); state.project.dirty.mark(next); }
      if (state.currentFile === from) state.currentFile = next;
      if (state.mainDoc === from) setMain(next, { remember: remembered === from });
    }
    if (state.currentFile && moves.some(([, next]) => next === state.currentFile)) {
      $("savestate").textContent = state.currentFile;
      termPlaceholder();
    }
    await refreshFiles();
    scheduleSync();
    log(`renamed ${path}${folder ? "/" : ""} to ${to}${folder ? `/ (${plural(moves.length, "file")})` : ""}`, "ok");
    // The editor page's review threads follow the file (app/review.js).
    document.dispatchEvent(new CustomEvent("rrd-renamed", { detail: { from: path, to } }));
  });
}

async function deletePath(path, { folder = false } = {}) {
  if (notYet()) return;
  const affected = folder ? filesUnder(state.files, path) : [path];
  const what = folder ? `${path}/ and the ${affected.length} file${affected.length === 1 ? "" : "s"} in it` : path;
  if (!confirm(`Delete ${what}? The branch keeps its history; the next sync removes ` +
               `${affected.length === 1 ? "it" : "them"} from the project.`)) return;
  await fileOp(async () => {
    await diskRemove(path, { folder });
    for (const file of affected) {
      buffers.drop(file);
      copies.drop(file);
      pendingSaves.drop(file);
      journalDrop(file);
      if (state.project) state.project.dirty.mark(file);
    }
    const closing = affected.includes(state.currentFile);
    await refreshFiles();
    scheduleSync();
    log(`deleted ${what}`, "ok");
    if (closing) await closeEditor();
  });
}

$("newFile").addEventListener("click", () => newFile());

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

function applySidebar({ keep = true } = {}) {
  $("sidebar").classList.toggle("collapsed", sidebar.collapsed);
  document.querySelector("main").style.setProperty("--sidebar-w", `${sidebar.collapsed ? 36 : sidebar.width}px`);
  $("sidebarToggle").innerHTML = sidebar.collapsed ? "&#9656;" : "&#9666;";
  if (!keep) return;   // mid-drag: storage is written once, at its end
  try {
    localStorage.setItem("tex.sidebarWidth", String(sidebar.width));
    localStorage.setItem("tex.sidebarCollapsed", sidebar.collapsed ? "1" : "");
    localStorage.setItem("tex.treeClosed", JSON.stringify([...sidebar.closed]));
  } catch { /* ignore */ }
}

function renderTree() {
  // The editor page's file tabs (editor-shell.js) close the tab of a file
  // that is gone; the tree alone cannot say, a collapsed folder's files
  // having no rows.
  document.dispatchEvent(new CustomEvent("rrd-files", { detail: { files: state.files.slice() } }));
  announceSession();
  const box = $("filetree");
  box.innerHTML = "";
  if (!state.files.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = state.booted ? "No files yet. Add files to begin." : "The project appears here after Boot.";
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
    const row = treeRow(head, [
      ["+", `New file in ${path}/`, () => newFile(path)],
      ["✎", `Rename ${path}/`, () => renamePath(path, { folder: true })],
      ["✕", `Delete ${path}/ and everything in it`, () => deletePath(path, { folder: true }), "del"]
    ]);
    // Files dropped on this row land in this folder.
    row.dataset.folder = path;
    box.appendChild(row);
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
    box.appendChild(treeRow(file, [
      ["⤓", `Download ${path}`, () => downloadFile(path), "", true],
      ["✎", `Rename ${path}`, () => renamePath(path)],
      ["✕", `Delete ${path}`, () => deletePath(path), "del"]
    ]));
  }
}

// A file opened by path, as a tree row's click opens it: the editor page's
// tabs ask this way, since a file in a collapsed folder has no row to click.
/**
 * The project's files as text, for editor.html's tools (app/tools.js,
 * "rrd-project"): a save that has not reached the disk yet is its file's
 * text, binary files are left out.
 */
async function projectTexts(accept) {
  const paths = state.files.filter(accept);
  const read = branchMode() ? await diskReadMany(paths) : await guestLock.run(() => diskReadMany(paths));
  const decoder = new TextDecoder();
  const out = new Map();
  for (const path of paths) {
    const bytes = pendingSaves.get(path) ?? read.get(path);
    if (bytes && !isBinary(path, bytes)) out.set(path, decoder.decode(bytes));
  }
  return out;
}

/**
 * Change files of the project by path, in one hold of the guest: each is
 * read, given to `change(path, text)` (null for a file that is not there)
 * and written when it answers another text, as an upload is -- one archive,
 * marked for the project lane, kept in this browser until a commit carries
 * it. Resolves to path -> {before, after} of those written.
 */
async function updateProject(paths, change) {
  if (!(state.booted || state.branchSession)) throw new Error("the project is still opening");
  const release = await guestLock.acquire();
  try {
    const read = await diskReadMany(paths.filter((path) => state.files.includes(path)));
    const done = new Map();
    const writes = [];
    for (const path of paths) {
      const bytes = pendingSaves.get(path) ?? read.get(path);
      if (!bytes && state.files.includes(path)) throw new Error(`${path} could not be read`);
      const before = bytes ? editableText(path, bytes) : null;
      const after = change(path, before);
      if (after === null || after === before) continue;
      writes.push({ path: before === null ? checkNewPath(path, state.files) : path, bytes: toBytes(after) });
      done.set(path, { before, after });
    }
    if (!writes.length) return done;
    await diskApply({ writes });
    for (const { path, bytes } of writes) {
      journalRecord(path, bytes);
      pendingSaves.drop(path);
      copies.put(path, bytes);
      if (state.project) state.project.dirty.mark(path);
    }
    await reconcileOpenFile(await refreshFiles());
    scheduleSync();
    log(`changed ${writes.map((w) => w.path).join(", ")}`, "ok");
    return done;
  } finally {
    release();
  }
}

document.addEventListener("rrd-project", (event) => {
  if (!(state.booted || state.branchSession) || !event.detail) return;
  event.detail.take({
    current: state.previewing ? null : state.currentFile,
    read: projectTexts,
    update: updateProject,
    // Those the page holds already, nothing asked of the guest or the host.
    known: (accept) => {
      const out = new Map();
      for (const path of state.files.filter(accept)) {
        const bytes = pendingSaves.get(path) ?? (branchMode() && state.branchSession.edits.get(path)) ?? copies.get(path);
        if (bytes) out.set(path, new TextDecoder().decode(bytes));
      }
      return out;
    }
  });
});

document.addEventListener("rrd-open", (event) => {
  const path = event.detail && event.detail.path;
  if (path && path !== state.currentFile && state.files.includes(path)) openFile(path).catch(report);
});

/**
 * Which project this page has open, and through which host, for the editor
 * page's review (app/review.js), whose record is on the project's own
 * `-review` ref: "rrd-session", said when either changes.
 */
let announced = null;
function announceSession() {
  const branch = currentBranch();
  if (!state.host || !branch || (announced && announced.host === state.host && announced.branch === branch)) return;
  announced = { host: state.host, branch };
  document.dispatchEvent(new CustomEvent("rrd-session", { detail: {
    host: state.host, branch, login: state.login || "", kind: $("hostKind").value
  } }));
}

// The editor page's Share (app/share.js): the repository's people and the
// project's link, through the host this page signed in with.
document.addEventListener("rrd-share", (event) => {
  if (!state.host || !currentBranch()) {
    status("Open the project first: sharing reads who can reach its repository.", "warn");
    return;
  }
  openShare({
    host: state.host, kind: $("hostKind").value, repo: `${state.host.owner}/${state.host.repo}`,
    branch: currentBranch(), title: (event.detail && event.detail.title) || currentBranch(),
    me: state.login || "", app: !!(state.authRecord && state.authRecord.app),
    settings: state.projectSettings && state.projectSettings.branch === currentBranch() ? state.projectSettings.saved : null
  });
});

/**
 * A tree row: the row's own button and its actions beside it (a button cannot
 * hold buttons). The actions show on hover and on keyboard focus.
 */
function treeRow(button, actions) {
  const row = document.createElement("div");
  row.className = "tree-row";
  const acts = document.createElement("span");
  acts.className = "acts";
  for (const [label, title, run, kind, readOnly] of actions) {
    const act = document.createElement("button");
    act.textContent = label;
    act.title = title;
    act.setAttribute("aria-label", title);
    if (kind) act.className = kind;
    // A session without the machine writes as a machine does (diskApply()),
    // and a download reads the branch's copy before either is open
    // (downloadFile()). Offered only once the machine was up, every action
    // was greyed out where editor.html opens most projects: without it.
    act.disabled = !(state.booted || state.branchSession || (readOnly && state.glance));
    act.addEventListener("click", (event) => { event.stopPropagation(); run(); });
    acts.appendChild(act);
  }
  row.append(button, acts);
  return row;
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
      applySidebar({ keep: false });
    };
    // Lost however the drag ends: a touch the browser took over sends no
    // pointerup, and the grip went on following the pointer.
    grip.addEventListener("pointermove", move);
    grip.addEventListener("lostpointercapture", () => { grip.removeEventListener("pointermove", move); applySidebar(); }, { once: true });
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

function applySplit({ keep = true } = {}) {
  const main = document.querySelector("main");
  main.style.setProperty("--editor-fr", `${split.editor}fr`);
  main.style.setProperty("--pdf-fr", `${1 - split.editor}fr`);
  if (keep) try { localStorage.setItem("tex.editorSplit", String(split.editor)); } catch { /* ignore */ }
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
      applySplit({ keep: false });
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("lostpointercapture", () => { grip.removeEventListener("pointermove", move); applySplit(); }, { once: true });
  });
}

applySplit();

renderTree();
applySidebar();

/** A new project starts with something to compile rather than with nothing. */
const STARTER = "\\documentclass{article}\n\\begin{document}\nHello, paper.\n\\end{document}\n";

async function starterDocument() {
  const bytes = toBytes(STARTER);
  await texFiles.write(guestRun, state.emulator, { path: "main.tex", bytes });
  // The page's copy, which the scan below vouches for: boot opens it from here.
  copies.put("main.tex", bytes);
  await refreshFiles();
}

/**
 * A new project's first files, when the projects page made it from a
 * template or a .zip: they wait in this browser under the URL's `seed=` id
 * (src/tex/seed.js), and are written in place of the starter, as one archive
 * the way an upload is. Marked owed like an upload, they reach the branch
 * with the first sync. False when the URL names no seed or none is left for
 * this branch -- a reload after the first boot finds it used -- and the
 * starter is written as before.
 */
async function seedProject(branch) {
  const id = new URLSearchParams(location.search).get("seed");
  if (!id) return false;
  const store = idbSeedStore();
  let seed = null;
  try { seed = await takeSeed(store, id, branch); } catch (err) { log(`the new project's files could not be read: ${err.message}`, "warn"); }
  if (!seed) return false;
  for (const { path } of seed.files) texFiles.safePath(path);
  let batch = [];
  let size = 0;
  for (const file of seed.files) {
    if (batch.length && size + file.bytes.length > UPLOAD_BATCH_BYTES) {
      await texFiles.apply(guestRun, state.emulator, { writes: batch });
      batch = [];
      size = 0;
    }
    batch.push(file);
    size += file.bytes.length;
  }
  if (batch.length) await texFiles.apply(guestRun, state.emulator, { writes: batch });
  for (const { path, bytes } of seed.files) {
    copies.put(path, bytes);
    state.project.dirty.mark(path);
  }
  await refreshFiles();
  if (seed.main && state.files.includes(seed.main)) setMain(seed.main);
  await dropSeed(store, id).catch(() => {});
  log(`the new project starts with ${seed.files.length} file${seed.files.length === 1 ? "" : "s"}`, "ok");
  return true;
}

/**
 * Show a project file in the editor pane. A file that is not text is shown
 * as a preview instead -- an image as itself, a PDF figure as its first page
 * -- and never reaches the editor: decoded, an image becomes replacement
 * characters, and the next keystroke would save them over it.
 */
async function openFile(name, { refresh = true, trusted = false } = {}) {
  // Without the machine: the session's copy (a branch session), or the
  // branch's, read-only, while the machine boots (the glance).
  if (!state.booted) return state.branchSession ? branchOpen(name) : state.glance ? glanceOpen(name) : false;
  // The latest click wins: a read that waited out a busy guest must not
  // replace a file opened after it was asked for.
  const seq = ++openSeq;
  // Every read goes through the console, one command at a time, and a
  // compile's pass is one command: a file clicked during a compile did not
  // open until the pass ended. While anything holds the guest, the page's
  // copy of the file opens at once (editing.js FileCopies) and the disk is
  // read again after (checkOpened()), and the file being left is saved
  // behind the holder instead of waited on. A caller that holds the guest
  // itself and has just read or written the file says it is `trusted`: its
  // copy is the disk's, and needs no second look.
  const busy = guestLock.busy;
  await leaveFile(busy);
  // An edit a queued save could not put on the disk is newer than both the
  // page's read copy and the disk. It opens as dirty, and the next save tries
  // again.
  const pending = pendingSaves.get(name);
  const copy = pending ?? (busy || trusted ? copies.get(name) : undefined);
  let bytes = copy;
  const hadPending = !!pending;
  if (!bytes) {
    if (busy) $("savestate").textContent = `opening ${name} (waiting for the machine…)`;
    bytes = await readProjectFile(name);
    if (seq !== openSeq) return false;
  }
  // Typing can continue while the read is in flight; what was typed belongs
  // to the file being left, so it is written before that file's state is put
  // away.
  await leaveFile(guestLock.busy);
  if (seq !== openSeq) return false;
  // A file the glance showed is the branch's text, read-only: not kept as the file's state.
  const fromGlance = state.glanceShown;
  state.glanceShown = false;
  if (state.currentFile && !state.previewing && !fromGlance) buffers.put(state.currentFile, view.state);

  if (isBinary(name, bytes)) {
    state.currentFile = name;
    state.dirty = false;
    $("savestate").textContent = `${name} (preview)`;
    if (!await showPreview(name, bytes)) return false;
  } else {
    const text = new TextDecoder().decode(bytes);
    hidePreview();
    // setState does not run update listeners, so the swap is not an edit.
    view.setState(buffers.take(name, text) ?? EditorState.create({ doc: text, extensions: editorExtensions }));
    // A kept state remembers the theme and spellcheck it was made under.
    reconfigureEditor();
    state.currentFile = name;
    state.dirty = hadPending;
    $("savestate").textContent = hadPending ? `${name} (unsaved)` : name;
    applyDiagnostics();
    if (lintOn() && !state.lint.has(name)) guestLock.run(() => lintFile(name)).catch(() => {});
  }
  renderOutline();
  termPlaceholder();
  if (copy && !hadPending && !trusted) checkOpened(name, copy);
  // The queued save's failure is what put these bytes here; try the write
  // again after the usual quiet period.
  if (hadPending) scheduleSave();
  // A caller that has just scanned says so: boot's own scan ran a moment
  // before, and the second cost two round trips of every boot. Neither is
  // owed while the guest is held: its holder rescans when it is done (a
  // compile, a file operation), and this one would wait it out.
  if (refresh && !busy) await refreshFiles();
  return true;
}

let openSeq = 0;

/**
 * The open file's unsaved text, written before the editor shows another.
 * With the guest free the write is awaited (saveNow()); while it is held the
 * write queues behind the holder, the way the debounced save does, and the
 * copy takes the text now, so reopening the file before the write lands
 * shows the edits rather than the disk's older bytes.
 */
async function leaveFile(busy) {
  if (!state.currentFile || !state.dirty || state.previewing) return;
  if (!busy) { await saveNow(); return; }
  const file = state.currentFile;
  const bytes = toBytes(view.state.doc.toString());
  copies.put(file, bytes);
  journalRecord(file, bytes);
  state.dirty = false;
  clearTimeout(state.saveTimer);
  queuedLeaveWrites.add(file);
  guestLock.run(async () => {
    await texFiles.write(guestRun, state.emulator, { path: file, bytes });
    copies.put(file, bytes);
    // A retry that landed supersedes bytes an earlier queued save kept.
    pendingSaves.drop(file);
    if (state.project) state.project.dirty.mark(file);
    scheduleSync();
  }).then(() => queuedLeaveWrites.delete(file)).catch((err) => {
    // The write did not land. The bytes stay here, not only in the editor:
    // the editor may be showing another file by now, and reopening this one
    // would read the disk's older text and discard the modified buffer
    // (editing.js Buffers.take). The next open shows these bytes and marks
    // the buffer dirty, and readProjectChanges() hands them to the project
    // lane even if it is never opened again.
    queuedLeaveWrites.delete(file);
    pendingSaves.put(file, bytes);
    if (state.project) state.project.dirty.mark(file);
    if (state.currentFile === file) state.dirty = true;
    log(`${file} could not be saved after the machine was free: ${err.message}; ` +
        "its edits are kept and the next save or sync will write them", "bad");
  });
}

/**
 * Put the edits queued saves could not land onto the disk, with the guest
 * held: a sync does this first, so what it captures and records has them.
 * One that lands is dropped and its copy is the disk's; one that fails again
 * stays, still carried by the project lane (readProjectChanges()), and the
 * disk's record names what the disk really holds (recordProjectBase()).
 */
async function writePendingSaves() {
  for (const [path, bytes] of pendingSaves.snapshot()) {
    try {
      await texFiles.write(guestRun, state.emulator, { path, bytes });
      // A newer failed save of the same file, queued meanwhile, stays.
      if (pendingSaves.get(path) === bytes) pendingSaves.drop(path);
      copies.put(path, bytes);
      if (state.project) state.project.dirty.mark(path);
    } catch (err) {
      log(`${path}: the edits a save could not write are still held (${err.message}); ` +
          "the next sync writes them again", "warn");
    }
  }
}

/**
 * A file opened from the page's copy, compared with the disk once the guest
 * is free -- after the holder, and after any save queued before -- since a
 * compile or a terminal command may have rewritten it since the copy was
 * taken. The editor follows the disk when the file is still open and has no
 * edits of its own; with edits it says so, as reconcileOpenFile() does.
 */
function checkOpened(name, shown) {
  guestLock.run(() => readProjectFile(name)).then(async (bytes) => {
    if (state.currentFile !== name || sameBytes(bytes, shown)) return;
    if (!state.previewing && new TextDecoder().decode(bytes) === view.state.doc.toString()) return;
    if (state.dirty) {
      log(`${name} changed on the machine while it was open from the page's copy; ` +
          "saving will replace the machine's version", "warn");
      return;
    }
    await openFile(name, { refresh: false });
  }).catch(() => { /* the next open or scan reads it again */ });
}

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * A project file's bytes in one guest command (files.js readMany()), where
 * read() is two: a test -f, then the cp. Missing is the same MountError.
 */
async function readProjectFile(path) {
  const bytes = (await texFiles.readMany(guestRun, state.emulator, [path])).get(path);
  if (!bytes) throw new fsModule.MountError(fsModule.MISSING, `${path} is not in the project.`);
  copies.put(path, bytes);
  return bytes;
}

// --- previews ------------------------------------------------------------------------

const preview = { url: null, pdf: null };

/** Counts what the preview pane has shown: a drawing whose number has passed is not the one on screen. */
let previewSeq = 0;

/**
 * Put a binary file in the editor pane's place. Read-only by construction.
 * Drawing a PDF figure takes a moment, and another file can be opened in it:
 * the pane is a preview from the start, not from the drawing's end -- marked
 * at the end, the text file opened meanwhile became a "preview", which is
 * never saved, and what was typed into it was lost. Resolves to whether this
 * preview is still the one shown.
 */
async function showPreview(name, bytes) {
  hidePreview();
  const seq = previewSeq;
  state.previewing = true;
  const box = $("preview");
  $("editor").hidden = true;
  box.hidden = false;
  const caption = document.createElement("div");
  caption.textContent = `${name} · ${(bytes.length / 1024).toFixed(0)} KB · binary, not editable here`;
  const kind = previewKind(name);
  try {
    if (kind && kind.kind === "image") {
      preview.url = URL.createObjectURL(new Blob([bytes], { type: kind.type }));
      const img = document.createElement("img");
      img.alt = name;
      img.src = preview.url;
      box.append(img, caption);
    } else if (kind && kind.kind === "pdf") {
      // Its own document, not the viewer's: the compiled PDF stays where it is.
      const pdf = await pdfjs.getDocument({ data: bytes.slice(), ...PDF_OPTIONS }).promise;
      if (seq !== previewSeq) { destroyPdf(pdf); return false; }
      preview.pdf = pdf;
      const page = await pdf.getPage(1);
      if (seq !== previewSeq) return false;
      const base = page.getViewport({ scale: 1 });
      const width = Math.max(200, box.clientWidth - 24);
      const viewport = page.getViewport({ scale: Math.min(2, width / base.width) * (devicePixelRatio || 1) });
      const canvas = document.createElement("canvas");
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      canvas.style.width = `${viewport.width / (devicePixelRatio || 1)}px`;
      box.append(canvas, caption);
      await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
      if (seq === previewSeq && pdf.numPages > 1) caption.textContent += ` · page 1 of ${pdf.numPages}`;
    } else {
      box.append(caption);
    }
  } catch (err) {
    if (seq !== previewSeq) return false;   // its document went with it
    caption.textContent += ` · could not be shown (${err.message})`;
    if (!caption.isConnected) box.append(caption);
  }
  return seq === previewSeq;
}

/**
 * A figure's preview for the editor page's Visual mode (app/visual.js asks
 * with "rrd-figure"): an image's own bytes, a PDF's first page drawn, as an
 * object URL the asker keeps, or null for a type no browser shows (EPS).
 * The bytes come as Download's do: the branch's copy before the machine is
 * up, else the page's copy of the file, else the disk.
 */
async function figurePreview(path) {
  const kind = previewKind(path);
  if (!kind || !state.files.includes(path)) return null;
  let bytes;
  if (!state.booted && (state.branchSession || state.glance)) {
    bytes = await (state.branchSession ? sessionRead(state.branchSession, path) : state.glance.read(path));
  } else if (state.booted) {
    bytes = copies.get(path) || await guestLock.run(() => readProjectFile(path));
  } else {
    return null;
  }
  if (kind.kind === "image") return URL.createObjectURL(new Blob([bytes], { type: kind.type }));
  const pdf = await pdfjs.getDocument({ data: bytes.slice(), ...PDF_OPTIONS }).promise;
  try {
    const page = await pdf.getPage(1);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: Math.min(2, 480 / base.width) * (devicePixelRatio || 1) });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    return blob ? URL.createObjectURL(blob) : null;
  } finally {
    destroyPdf(pdf);
  }
}
document.addEventListener("rrd-figure", (event) => {
  const { path, reply } = event.detail || {};
  if (typeof reply === "function") reply(figurePreview(path));
});

function hidePreview() {
  previewSeq++;
  if (preview.url) { URL.revokeObjectURL(preview.url); preview.url = null; }
  if (preview.pdf) { destroyPdf(preview.pdf); preview.pdf = null; }
  $("preview").innerHTML = "";
  $("preview").hidden = true;
  $("editor").hidden = false;
  state.previewing = false;
}

// --- editor help: completion, outline, word count, spelling ------------------------

/**
 * What completion offers, read from the project: labels from every .tex
 * source, citation keys from every .bib, the commands and environments the
 * sources define, and the printed numbers the main document's .aux gave its
 * labels. Kept per file with the scan signature it was read at, so a refresh
 * re-reads only what changed. The reads go one at a time through the shared
 * runner -- a user's save waits behind at most one of them, not the lot --
 * and only one refresh runs at once; a request during one runs once after.
 */
const assist = { files: new Map(), numbers: new Map(), auxSig: null, running: null, again: false };

/** A source larger than this is not read for completion (it is not a source). */
const ASSIST_MAX_BYTES = 2 * 1024 * 1024;

function refreshAssist() {
  if (assist.running) { assist.again = true; return assist.running; }
  assist.running = (async () => {
    try {
      do {
        assist.again = false;
        await refreshAssistOnce();
      } while (assist.again);
    } catch { /* a convenience: a failed read leaves the old index */ }
    finally { assist.running = null; }
  })();
  return assist.running;
}

async function refreshAssistOnce() {
  const scan = state.scan;
  if (!scan || !state.emulator) return;
  for (const path of [...assist.files.keys()]) if (!scan.has(path)) assist.files.delete(path);
  for (const [path, signature] of scan) {
    const kind = /\.tex$/i.test(path) && !path.startsWith("xref-") ? "tex" : /\.bib$/i.test(path) ? "bib" : null;
    if (!kind) continue;
    const cached = assist.files.get(path);
    if (cached && cached.signature === signature) continue;
    if (Number(signature.split(" ")[0]) > ASSIST_MAX_BYTES) continue;
    const bytes = await texFiles.maybeRead(guestRun, state.emulator, { path });
    if (!bytes) continue;
    const text = new TextDecoder().decode(bytes);
    assist.files.set(path, kind === "tex"
      ? { signature, kind, labels: labelsIn(text), ...definitionsIn(text) }
      : { signature, kind, entries: bibEntries(text) });
  }
  // The printed numbers: \ref{sec:x} offered as "sec:x  3.2".
  const aux = state.mainDoc ? state.mainDoc.replace(/\.tex$/i, ".aux") : null;
  const auxSig = aux && scan.get(aux);
  if (auxSig && auxSig !== assist.auxSig) {
    const bytes = await texFiles.maybeRead(guestRun, state.emulator, { path: aux });
    if (bytes) assist.numbers = labelsFromAux(new TextDecoder().decode(bytes));
    assist.auxSig = auxSig;
  }
}

/**
 * The completion source. The open buffer is read live -- a label typed a
 * second ago is offered before any save -- and everything else comes from
 * the index above.
 */
function texCompletions(context) {
  if (state.previewing) return null;
  const line = context.state.doc.lineAt(context.pos);
  const asked = completionContext(line.text.slice(0, context.pos - line.from));
  if (!asked) return null;
  // A bare backslash is a lot of noise mid-sentence; ask for at least a letter.
  if (asked.kind === "command" && !asked.prefix && !context.explicit) return null;
  const from = line.from + asked.from;
  const open = state.currentFile;
  const others = [...assist.files].filter(([path]) => path !== open).map(([, f]) => f);
  const live = asked.kind === "cite" ? null : context.state.doc.toString();

  let options = [];
  if (asked.kind === "ref") {
    const keys = new Set([...labelsIn(live), ...others.flatMap((f) => f.labels || []), ...assist.numbers.keys()]);
    options = [...keys].filter((k) => !k.startsWith("xr@")).map((key) => ({
      label: key, type: "variable", detail: assist.numbers.get(key) || "", apply: applyKey(key)
    }));
  } else if (asked.kind === "cite") {
    const seen = new Set();
    for (const file of others) {
      for (const entry of file.entries || []) {
        if (seen.has(entry.key)) continue;
        seen.add(entry.key);
        options.push({
          label: entry.key, type: "constant", detail: entry.year, apply: applyKey(entry.key),
          info: [entry.author, entry.title].filter(Boolean).join(": ") || undefined
        });
      }
    }
  } else if (asked.kind === "env") {
    const defined = [...definitionsIn(live).environments, ...others.flatMap((f) => f.environments || [])];
    const begin = /\\begin\{[A-Za-z*]*$/.test(line.text.slice(0, context.pos - line.from));
    options = [...new Set([...ENVIRONMENTS, ...defined])].map((name) => ({
      label: name, type: "type", apply: begin ? applyBegin(name) : undefined
    }));
  } else {
    const defined = [...definitionsIn(live).commands, ...others.flatMap((f) => f.commands || [])];
    options = [...new Set([...COMMANDS, ...defined])].map((name) => ({ label: `\\${name}`, type: "function" }));
  }
  return { from, options, validFor: asked.kind === "command" ? /^\\[A-Za-z@]*$/ : /^[^{},\s]*$/ };
}

/**
 * A key completed inside \ref{ or \cite{: the key, and the closing brace
 * when nothing closes the group yet (closeBrackets adds one as the brace is
 * typed, but not for pasted or older text). A key list goes on with a comma.
 */
function applyKey(key) {
  return (editor, completion, from, to) => {
    const next = editor.state.sliceDoc(to, to + 1);
    const insert = next === "}" || next === "," ? key : `${key}}`;
    editor.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length } });
  };
}

/**
 * \begin{name} completed: the name, the closing brace if it is missing, and
 * the \end{name} below it with the cursor on the line between -- unless the
 * line goes on after the brace, in which case only the name goes in.
 */
function applyBegin(name) {
  return (editor, completion, from, to) => {
    const line = editor.state.doc.lineAt(to);
    const closed = editor.state.sliceDoc(to, to + 1) === "}";
    const rest = editor.state.sliceDoc(to + (closed ? 1 : 0), line.to);
    if (rest.trim()) {
      editor.dispatch({ changes: { from, to, insert: name }, selection: { anchor: from + name.length } });
      return;
    }
    const indent = line.text.match(/^\s*/)[0];
    const head = `${name}}`;
    const insert = `${head}\n${indent}  \n${indent}\\end{${name}}`;
    editor.dispatch({
      changes: { from, to: to + (closed ? 1 : 0), insert },
      selection: { anchor: from + head.length + 1 + indent.length + 2 }
    });
  };
}

/** The outline of the open file, in the sidebar; refreshed after typing stops. */
let outlineTimer = null;
let outlineEntries = [];
/** Collapsed sections, keyed by file and the titles of the path down to one. */
const collapsedOutline = new Set();

function scheduleOutline() {
  clearTimeout(outlineTimer);
  outlineTimer = setTimeout(renderOutline, 400);
}

/** A key that survives a re-render while the text around a section changes. */
function outlineSectionKey(entries, parent, index) {
  const path = [];
  for (let at = index; at >= 0; at = parent[at]) path.unshift(`${entries[at].kind}\u0001${entries[at].title}`);
  return `${state.currentFile || ""}\u0000${path.join("\u0000")}`;
}

function renderOutline() {
  const box = $("outline");
  box.innerHTML = "";
  outlineEntries = state.currentFile && !state.previewing ? outline(view.state.doc.toString()) : [];
  if (!outlineEntries.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = state.currentFile ? "No sections in this file." : "Sections of the open file appear here.";
    box.appendChild(empty);
    return;
  }
  const top = Math.min(...outlineEntries.map((e) => e.level));
  const { parent, children } = outlineTree(outlineEntries);
  const hidden = new Set();
  outlineEntries.forEach((entry, index) => {
    if (hidden.has(index)) return;
    const own = children[index];
    const key = outlineSectionKey(outlineEntries, parent, index);
    const collapsed = own.length > 0 && collapsedOutline.has(key);
    if (collapsed) {
      const collapse = (at) => {
        for (const child of children[at]) { hidden.add(child); collapse(child); }
      };
      collapse(index);
    }

    const row = document.createElement("div");
    row.className = "outline-row";
    row.style.setProperty("--depth", entry.level - top);

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "outline-toggle";
    toggle.dataset.entry = String(index);
    if (own.length) {
      toggle.textContent = collapsed ? "\u25b8" : "\u25be";
      toggle.title = collapsed ? "Expand section" : "Collapse section";
      toggle.setAttribute("aria-expanded", String(!collapsed));
      toggle.setAttribute("aria-label", `${collapsed ? "Expand" : "Collapse"} ${entry.title || entry.kind}`);
      toggle.addEventListener("click", () => {
        if (collapsed) collapsedOutline.delete(key); else collapsedOutline.add(key);
        renderOutline();
        $("outline").querySelector(`.outline-toggle[data-entry="${index}"]`)?.focus();
      });
    } else {
      toggle.classList.add("leaf");
      toggle.tabIndex = -1;
      toggle.setAttribute("aria-hidden", "true");
    }

    const link = document.createElement("button");
    link.type = "button";
    link.className = "outline-entry";
    link.dataset.entry = String(index);
    link.textContent = entry.title || `(${entry.kind})`;
    link.title = `${entry.kind}${entry.starred ? "*" : ""}, line ${entry.line}`;
    link.addEventListener("click", () => gotoLine(entry.line));

    row.append(toggle, link);
    box.appendChild(row);
  });
  markCurrentSection();
}

function markCurrentSection() {
  if (!outlineEntries.length) return;
  const line = view.state.doc.lineAt(view.state.selection.main.head).number;
  const current = sectionAt(outlineEntries, line);
  [...$("outline").querySelectorAll(".outline-entry")].forEach((el) => {
    el.classList.toggle("on", Number(el.dataset.entry) === current);
  });
}

/**
 * The main document's words, and those of every file it \input s, the way
 * texcount reports a project: running text, headings, captions, formulas.
 * Each file is read once (the open one from the editor, unsaved edits
 * included); a cycle or a missing file stops that branch, not the count.
 */
async function countProjectWords() {
  if (!state.mainDoc) { status("There is no main document to count.", "warn"); return; }
  if (!state.booted) {
    try { if (!await needMachine("a word count")) return; } catch (err) { report(err); return; }
  }
  $("wordCount").disabled = true;
  try {
    const totals = { words: 0, headers: 0, captions: 0, inlineMath: 0, displayMath: 0 };
    const counted = [];
    const missing = [];
    const seen = new Set();
    const visit = async (path, depth) => {
      if (seen.has(path) || depth > 12) return;
      seen.add(path);
      let text;
      if (path === state.currentFile && !state.previewing) text = view.state.doc.toString();
      else {
        const bytes = state.files.includes(path) ? await texFiles.maybeRead(guestRun, state.emulator, { path }) : null;
        if (!bytes) { missing.push(path); return; }
        text = new TextDecoder().decode(bytes);
      }
      const count = countWords(text);
      for (const key of Object.keys(totals)) totals[key] += count[key];
      counted.push({ path, words: count.words });
      for (const child of includesOf(text)) await visit(child, depth + 1);
    };
    await visit(state.mainDoc, 0);
    showWordCount(totals, counted, missing);
  } catch (err) {
    report(err);
  } finally {
    $("wordCount").disabled = !state.booted;
  }
}

function showWordCount(totals, counted, missing) {
  const body = $("wordBody");
  body.innerHTML = "";
  const table = document.createElement("table");
  const rows = [
    ["Words in text", totals.words], ["Words in headers", totals.headers],
    ["Words in captions", totals.captions], ["Inline math", totals.inlineMath],
    ["Displayed math", totals.displayMath]
  ];
  for (const [label, value] of rows) {
    const tr = document.createElement("tr");
    const name = document.createElement("td");
    name.textContent = label;
    const n = document.createElement("td");
    n.className = "n";
    n.textContent = value.toLocaleString();
    tr.append(name, n);
    table.appendChild(tr);
  }
  const files = document.createElement("div");
  files.className = "files";
  files.textContent = `${counted.length} file${counted.length === 1 ? "" : "s"}: ` +
    counted.map((c) => `${c.path} (${c.words})`).join(", ") +
    (missing.length ? `. Not found: ${missing.join(", ")}.` : ".");
  body.append(table, files);
  $("wordDialog").showModal();
}

$("wordCount").addEventListener("click", () => { countProjectWords(); });
$("keysHelp").addEventListener("click", () => { $("keysDialog").showModal(); });

// --- lint ------------------------------------------------------------------------

/**
 * chktex over the open file (src/tex/lint.js), opt-in like auto-compile: it
 * is a guest command per save. Unlocked, like saveNow: callers hold the
 * guest. The report is written in the chroot's /tmp and read off the disk,
 * because the console's 400-character tail cannot carry it.
 */
let lintEnabled = false;
try { lintEnabled = localStorage.getItem("tex.lint") === "1"; } catch { /* ignore */ }
$("lint").checked = lintEnabled;
function lintOn() { return lintEnabled && state.chktex !== false; }

async function lintFile(path) {
  if (!lintOn() || !path || !/\.tex$/i.test(path) || !state.booted) return;
  if (!state.chrootReady) await ensureChroot();
  if (state.chktex === undefined) {
    const { ok } = await alpineModule.inside(guestRun, "command -v chktex >/dev/null");
    state.chktex = ok;
    if (!ok) {
      $("lint").disabled = true;
      $("lint").title = "This machine has no chktex.";
      log("lint: this machine has no chktex, so there is nothing to check with", "warn");
      return;
    }
  }
  await alpineModule.inside(guestRun, `cd ${texFiles.PROJECT_IN_CHROOT} && ${chktexCommand(path)}`);
  let items = [];
  try {
    items = parseChktex(new TextDecoder().decode(
      await texFiles.readDiskFile(guestRun, state.emulator, { path: REPORT_ON_DISK })));
  } catch { /* no report is no marks */ }
  state.lint.set(path, items);
  if (state.currentFile === path && !state.previewing) applyDiagnostics();
}

$("lint").addEventListener("change", () => {
  lintEnabled = $("lint").checked;
  try { localStorage.setItem("tex.lint", lintEnabled ? "1" : ""); } catch { /* ignore */ }
  if (lintEnabled && state.currentFile) {
    const file = state.currentFile;
    guestLock.run(() => lintFile(file)).catch(report);
  } else {
    state.lint.clear();
    applyDiagnostics();
  }
});

$("spellcheck").checked = spellOn;
$("spellcheck").addEventListener("change", () => {
  spellOn = $("spellcheck").checked;
  try { localStorage.setItem("tex.spellcheck", spellOn ? "1" : ""); } catch { /* ignore */ }
  reconfigureEditor();
});

$("wrap").checked = wrapOn;
$("wrap").addEventListener("change", () => {
  wrapOn = $("wrap").checked;
  try { localStorage.setItem("tex.wrap", wrapOn ? "1" : "0"); } catch { /* ignore */ }
  reconfigureEditor();
});

// --- history ----------------------------------------------------------------------

/**
 * The document's versions, read off the branch (src/tex/history.js): each
 * project commit, what it changed, and each changed file as a diff against
 * the version before. Restoring writes the old bytes into the workspace and
 * lets the next sync commit them, labelled as a restore -- the branch only
 * ever moves forward, which the lease, the CAS and the machine lane all
 * depend on. Commits, trees and blobs are immutable, so everything read is
 * cached for the session by id; only the list itself is re-read on open.
 */
const historyView = { entries: [], cache: new Map(), blobs: new Map(), version: null, file: null };
/** How far back the list goes: two pages on GitHub and GitLab, four on Forgejo. */
const HISTORY_LIMIT = 200;

function histStatus(text) { $("histStatus").textContent = text || ""; }

async function openHistory() {
  if (!state.host || !currentBranch()) return;
  $("histBranch").textContent = currentBranch();
  $("historyDialog").showModal();
  $("histVersions").innerHTML = "";
  $("histFiles").innerHTML = "";
  $("histDiff").innerHTML = `<div class="empty">Choose a version, then a file.</div>`;
  histStatus("reading the branch's commits…");
  try {
    historyView.entries = await state.host.history(currentBranch(), { limit: HISTORY_LIMIT });
  } catch (err) {
    // A branch the first sync has not created yet has no history to read.
    historyView.entries = [];
    if (![404, 409, 422].includes(err.status)) { histStatus(err.message); return; }
  }
  renderVersions();
}

function renderVersions() {
  const box = $("histVersions");
  box.innerHTML = "";
  const all = $("histAll").checked;
  const list = historyView.entries.filter((e) => all || isProjectVersion(e));
  const owed = owedPaths().length;
  histStatus(`${list.length} version${list.length === 1 ? "" : "s"}` +
             (historyView.entries.length >= HISTORY_LIMIT ? ` (the latest ${HISTORY_LIMIT} commits)` : "") +
             (owed ? ` · ${owed} change${owed === 1 ? "" : "s"} not synced yet, so not here` : ""));
  if (!list.length) {
    box.innerHTML = `<div class="empty">No versions yet: the first sync of an edit makes one.</div>`;
    return;
  }
  for (const entry of list) {
    const button = document.createElement("button");
    button.className = "hist-version" + (isProjectVersion(entry) ? "" : " machine");
    button.dataset.commit = entry.commit;
    const msg = document.createElement("span");
    msg.className = "msg";
    msg.textContent = String(entry.message || "").split("\n")[0].replace(/^project:\s*/, "") || "(no message)";
    const meta = document.createElement("span");
    meta.className = "meta";
    const when = entry.when ? new Date(entry.when) : null;
    meta.textContent = `${when && !isNaN(when) ? when.toLocaleString() : "?"} · ${entry.commit.slice(0, 8)}`;
    button.append(msg, meta);
    button.addEventListener("click", () => selectVersion(entry).catch((err) => histStatus(err.message)));
    box.appendChild(button);
  }
  const first = list[0];
  if (first) selectVersion(first).catch((err) => histStatus(err.message));
}

async function selectVersion(entry) {
  for (const el of $("histVersions").children) el.classList.toggle("on", el.dataset.commit === entry.commit);
  const files = $("histFiles");
  files.innerHTML = `<div class="empty">reading this version…</div>`;
  $("histDiff").innerHTML = "";
  const changes = await versionChanges(state.host, entry.commit, historyView.cache);
  historyView.version = { entry, ...changes };
  files.innerHTML = "";

  const actions = document.createElement("div");
  actions.className = "hist-actions";
  const restoreAll = document.createElement("button");
  restoreAll.textContent = "Restore the project to this version";
  restoreAll.disabled = !state.syncable || !changes.index.size;
  restoreAll.title = state.syncable
    ? "Every project file as it was here. The change is synced like an edit; history keeps the current version."
    : "This tab does not hold the branch's lease, so it cannot write to it.";
  restoreAll.addEventListener("click", () => restoreProject(historyView.version));
  const note = document.createElement("span");
  note.className = "note";
  note.textContent = `${changes.index.size} file${changes.index.size === 1 ? "" : "s"} in this version`;
  actions.append(restoreAll, note);
  files.appendChild(actions);

  if (!changes.changes.length) {
    files.insertAdjacentHTML("beforeend", `<div class="empty">This commit changed no project files.</div>`);
    return;
  }
  for (const change of changes.changes) {
    const button = document.createElement("button");
    button.className = "hist-file";
    button.dataset.path = change.path;
    const kind = document.createElement("span");
    kind.className = `kind ${change.change}`;
    kind.textContent = { added: "A", modified: "M", removed: "D" }[change.change];
    kind.title = change.change;
    const path = document.createElement("span");
    path.className = "path";
    path.textContent = change.path;
    path.title = change.path;
    const stat = document.createElement("span");
    stat.className = "stat";
    button.append(kind, path, stat);
    button.addEventListener("click", () => showChange(change, button).catch((err) => histStatus(err.message)));
    files.appendChild(button);
  }
  const first = files.querySelector(".hist-file");
  if (first) first.click();
}

async function blob(id) {
  if (!historyView.blobs.has(id)) historyView.blobs.set(id, await state.host.readObject(id));
  return historyView.blobs.get(id);
}

/** One changed file: its diff against the version before, and a way back. */
async function showChange(change, button) {
  for (const el of $("histFiles").querySelectorAll(".hist-file")) el.classList.toggle("on", el === button);
  const box = $("histDiff");
  // The path is the branch's, written by anyone the repository is shared
  // with: text, never markup.
  const reading = document.createElement("div");
  reading.className = "empty";
  reading.textContent = `reading ${change.path}…`;
  box.replaceChildren(reading);
  const before = change.before ? await blob(change.before) : new Uint8Array(0);
  const after = change.after ? await blob(change.after) : new Uint8Array(0);
  box.innerHTML = "";

  const version = historyView.version;
  const sha = version.entry.commit.slice(0, 8);
  const actions = document.createElement("div");
  actions.className = "hist-actions";
  const restore = document.createElement("button");
  // A file this version deleted comes back as it was just before.
  const target = change.after
    ? { id: change.after, label: `Restore ${change.path} as of ${sha}` }
    : { id: change.before, label: `Bring back ${change.path} (deleted in ${sha})` };
  restore.textContent = target.label;
  restore.disabled = !state.syncable;
  restore.addEventListener("click", () => restoreFile(change.path, target.id, sha));
  actions.appendChild(restore);
  box.appendChild(actions);

  if (isBinary(change.path, before) || isBinary(change.path, after)) {
    box.insertAdjacentHTML("beforeend", `<div class="empty"></div>`);
    box.lastChild.textContent = `Binary file: ${(before.length / 1024).toFixed(0)} KB → ${(after.length / 1024).toFixed(0)} KB.`;
    return;
  }
  const ops = lineDiff(new TextDecoder().decode(before), new TextDecoder().decode(after));
  if (!ops) {
    box.insertAdjacentHTML("beforeend", `<div class="empty">Too many changed lines to draw; restore it to see it.</div>`);
    return;
  }
  const { added, removed } = diffStat(ops);
  button.querySelector(".stat").textContent = `+${added} −${removed}`;
  const diff = document.createElement("div");
  diff.className = "hist-diff";
  for (const group of hunks(ops, 3)) {
    const hunk = document.createElement("div");
    hunk.className = "hunk";
    const head = document.createElement("div");
    head.className = "hunk-head";
    const first = group.find((o) => o.aLine) || {};
    const firstB = group.find((o) => o.bLine) || {};
    head.textContent = `@@ line ${first.aLine ?? 0} → ${firstB.bLine ?? 0}`;
    hunk.appendChild(head);
    for (const op of group) {
      const row = document.createElement("div");
      row.className = `row ${op.op}`;
      const a = document.createElement("span");
      a.className = "n";
      a.textContent = op.aLine ?? "";
      const b = document.createElement("span");
      b.className = "n";
      b.textContent = op.bLine ?? "";
      const sign = document.createElement("span");
      sign.textContent = op.op === "add" ? "+" : op.op === "del" ? "−" : "";
      const text = document.createElement("span");
      text.textContent = op.text;
      row.append(a, b, sign, text);
      hunk.appendChild(row);
    }
    diff.appendChild(hunk);
  }
  if (!diff.children.length) diff.innerHTML = `<div class="empty">No line changes (whitespace at the end only).</div>`;
  box.appendChild(diff);
}

/** One file back to a version's bytes, as a new change. */
async function restoreFile(path, id, sha) {
  if (!state.booted) {
    try { if (!await needMachine("a restore from history")) return; } catch (err) { report(err); return; }
  }
  const unsaved = state.currentFile === path && state.dirty;
  if (!confirm(`Restore ${path} as of ${sha}?` +
               (unsaved ? " Its unsaved edits here are replaced." : "") +
               " The current version stays in the history.")) return;
  await fileOp(async () => {
    const bytes = await blob(id);
    if (state.currentFile === path) state.dirty = false;
    await texFiles.write(guestRun, state.emulator, { path, bytes });
    if (state.project) { state.project.dirty.mark(path); state.project.note = `restore ${path} from ${sha}`; }
    await refreshFiles();
    scheduleSync();
    log(`restored ${path} as of ${sha}; the next sync commits it`, "ok");
    if (state.currentFile === path) await openFile(path);
  });
  histStatus(`${path} restored; the next sync carries it`);
}

/**
 * The whole project back to a version: its files written, and the files the
 * branch has now that it did not have then removed. Workspace files the
 * branch never had (new, unsynced work; build outputs) are left alone --
 * a restore is not a reason to lose work that is in no version at all.
 */
async function restoreProject(version) {
  if (!state.booted) {
    try { if (!await needMachine("a restore from history")) return; } catch (err) { report(err); return; }
  }
  const sha = version.entry.commit.slice(0, 8);
  const current = state.project ? state.project.index : new Map();
  const writes = [...version.index].filter(([path, id]) => current.get(path) !== id || state.project.dirty.has(path));
  const removes = [...current.keys()].filter((path) => !version.index.has(path) && state.files.includes(path));
  if (!writes.length && !removes.length) { histStatus("The project already matches this version."); return; }
  if (!confirm(`Restore the project to ${sha}? ${writes.length} file${writes.length === 1 ? "" : "s"} rewritten, ` +
               `${removes.length} removed. Unsaved edits to them are replaced; the current version stays in the history.`)) return;
  // The bytes first, eight reads at a time and outside the guest lock: a
  // compile or a sync need not wait on the network, and blobs never change.
  // Then every write and removal in one guest command (texFiles.apply). Each
  // path is marked before it is touched, so a restore that fails partway
  // still leaves what it did change for the next commit, as the per-file
  // loop did.
  histStatus(`reading ${writes.length} file${writes.length === 1 ? "" : "s"} from ${sha}…`);
  let bytes;
  try {
    bytes = await readBlobs(writes.map(([, id]) => id), (id) => state.host.readObject(id), { cache: historyView.blobs });
  } catch (err) {
    report(err);
    histStatus(`could not read ${sha}'s files: ${err.message}`);
    return;
  }
  await fileOp(async () => {
    histStatus(`restoring ${plural(writes.length + removes.length, "file")}…`);
    for (const [path] of writes) { state.project.dirty.mark(path); pendingSaves.drop(path); }
    for (const path of removes) { state.project.dirty.mark(path); pendingSaves.drop(path); }
    await texFiles.apply(guestRun, state.emulator, {
      writes: writes.map(([path, id]) => ({ path, bytes: bytes.get(id) })),
      removes
    });
    for (const path of removes) { buffers.drop(path); copies.drop(path); }
    for (const [path, id] of writes) copies.put(path, bytes.get(id));
    state.project.note = `restore project to ${sha}`;
    const open = state.currentFile;
    if (open && (writes.some(([p]) => p === open) || removes.includes(open))) state.dirty = false;
    await refreshFiles();
    scheduleSync();
    log(`restored the project to ${sha}: ${writes.length} written, ${removes.length} removed; the next sync commits it`, "ok");
    if (open && removes.includes(open)) await closeEditor();
    else if (open && writes.some(([p]) => p === open)) await openFile(open);
  });
  histStatus(`restored to ${sha}; the next sync carries it`);
}

$("history").addEventListener("click", () => { openHistory().catch((err) => histStatus(err.message)); });
$("histClose").addEventListener("click", () => $("historyDialog").close());
$("histAll").addEventListener("change", renderVersions);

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

$("addFilesInput").addEventListener("change", (event) => {
  // The picker prefixes the chosen folder's own name; the project is the
  // folder's contents, not the folder.
  const entries = [...event.target.files].map((file) => {
    const relative = (file.webkitRelativePath || file.name).split("/").slice(1).join("/");
    return { path: relative || file.name, file };
  });
  event.target.value = "";
  uploadEntries(entries);
});

// Single files, into the project's root: a figure or a .bib, where the
// folder picker made adding one file mean choosing a folder for it.
$("uploadFiles").addEventListener("click", () => $("uploadFilesInput").click());
$("uploadFilesInput").addEventListener("change", (event) => {
  const entries = [...event.target.files].map((file) => ({ path: file.name, file }));
  event.target.value = "";
  uploadEntries(entries);
});

/** An upload's files are written in archives of at most this many bytes. */
const UPLOAD_BATCH_BYTES = 32 * 1048576;

/**
 * Files onto the disk, each at its project path: the folder picker's, the
 * file picker's and a drop's. They travel as archives (texFiles.apply(), one
 * guest command for many files: thirty small files took 2.7-5.0 s written
 * one at a time and 0.1-0.45 s as one archive, measured on the guest), a
 * batch at a time so a folder of figures is not held in memory twice over.
 * Every path is checked before any lands.
 */
async function uploadEntries(entries) {
  // No machine needed: the files go to the disk, or to a session's copy of
  // the branch's files (diskApply()). notYet() is the read-only glance.
  if (notYet()) return;
  if (!entries.length) return;
  enable(["addFiles", "uploadFiles"], false);
  let release = null;
  try {
    // A lone .zip is most often a project on its way in -- Overleaf's
    // Download > Source, a journal's template -- so it is offered unpacked,
    // where it was dropped (zip.js unzip(), projectEntries()); declined, it is
    // uploaded as the file it is.
    if (entries.length === 1 && /\.zip$/i.test(entries[0].path) &&
        confirm(`Unpack ${entries[0].path} into the project?\n\n` +
                "OK unpacks its files (a file already in the project with the same name is replaced). " +
                "Cancel adds the .zip itself.")) {
      const at = entries[0].path.includes("/") ? entries[0].path.slice(0, entries[0].path.lastIndexOf("/") + 1) : "";
      const unpacked = projectEntries(await unzip(new Uint8Array(await entries[0].file.arrayBuffer())));
      if (!unpacked.length) throw new Error(`${entries[0].path} holds no files`);
      log(`unpacking ${entries[0].path}: ${unpacked.length} file${unpacked.length === 1 ? "" : "s"}`);
      entries = unpacked.map(({ path, bytes }) => ({ path: at + path, file: new Blob([bytes]) }));
    }
    for (const { path } of entries) texFiles.safePath(path);
    // An upload is many writes; a sync landing among them would commit half.
    release = await guestLock.acquire();
    let done = 0;
    const uploaded = new Set();
    let batch = [];
    let size = 0;
    const flush = async () => {
      if (!batch.length) return;
      await diskApply({ writes: batch });
      for (const { path } of batch) {
        pendingSaves.drop(path);
        if (state.project) state.project.dirty.mark(path);
        uploaded.add(path);
      }
      done += batch.length;
      status(`Added ${done} of ${plural(entries.length, "file")}.`, "idle");
      batch = [];
      size = 0;
    };
    for (const { path, file } of entries) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (batch.length && size + bytes.length > UPLOAD_BATCH_BYTES) await flush();
      batch.push({ path, bytes });
      size += bytes.length;
    }
    await flush();
    // The bytes are on the disk now; putting them on the branch takes a sync
    // of its own. Nothing later in this handler schedules one, so a session
    // that only added files and closed the tab would lose them at the next
    // boot, which puts the branch's state back onto the disk.
    scheduleSync();
    log(`${done} file${done === 1 ? "" : "s"} added to the project`, "ok");
    await refreshFiles();
    // The editor may hold the previous session's text for the file that was
    // just replaced; reload whatever it was showing so nothing stale can be
    // saved over the new bytes.
    if (state.currentFile && state.files.includes(state.currentFile)) {
      // openFile saves a dirty buffer before it reads; for a file the upload
      // just replaced, that save would be the stale text over the new bytes.
      if (uploaded.has(state.currentFile)) state.dirty = false;
      await openFile(state.currentFile);
    }
    status(`Added ${done} file${done === 1 ? "" : "s"}. Compile when ready.`, "ok");
  } catch (err) {
    report(err);
  } finally {
    release?.();
    enable(["addFiles", "uploadFiles"], state.booted || !!state.branchSession);
  }
}

/**
 * Files and folders dragged onto the file list, as uploads: dropped on a
 * folder's row they land inside it, anywhere else at the project's root,
 * and a dropped folder keeps its own name and tree -- what is dropped is
 * what appears where it was dropped. Folders are read through the entries
 * API (webkitGetAsEntry), which every current browser has.
 */
{
  const sidebarEl = $("sidebar");
  let depth = 0;
  const target = (event) => event.target.closest && event.target.closest(".tree-row[data-folder]");
  const clearTarget = () => { for (const el of sidebarEl.querySelectorAll(".drop-target")) el.classList.remove("drop-target"); };
  const carriesFiles = (event) => [...(event.dataTransfer?.types || [])].includes("Files");
  sidebarEl.addEventListener("dragenter", (event) => {
    if (!carriesFiles(event)) return;
    depth++;
    sidebarEl.classList.add("dropping");
  });
  sidebarEl.addEventListener("dragover", (event) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = state.booted || state.branchSession ? "copy" : "none";
    clearTarget();
    target(event)?.classList.add("drop-target");
  });
  sidebarEl.addEventListener("dragleave", (event) => {
    if (!carriesFiles(event)) return;
    if (--depth <= 0) { depth = 0; sidebarEl.classList.remove("dropping"); clearTarget(); }
  });
  sidebarEl.addEventListener("drop", async (event) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    depth = 0;
    sidebarEl.classList.remove("dropping");
    const folder = target(event)?.dataset.folder || "";
    clearTarget();
    try {
      const entries = await droppedEntries(event.dataTransfer);
      uploadEntries(entries.map(({ path, file }) => ({ path: folder ? `${folder}/${path}` : path, file })));
    } catch (err) {
      report(err);
    }
  });
}

/** Every file a drop carries, folders walked, as {path, file}. */
async function droppedEntries(transfer) {
  const roots = [...transfer.items]
    .filter((item) => item.kind === "file")
    .map((item) => (item.webkitGetAsEntry ? item.webkitGetAsEntry() : null));
  if (!roots.some(Boolean)) return [...transfer.files].map((file) => ({ path: file.name, file }));
  const out = [];
  const walk = async (entry, prefix) => {
    if (!entry) return;
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      out.push({ path: `${prefix}${entry.name}`, file });
      return;
    }
    if (!entry.isDirectory) return;
    const reader = entry.createReader();
    // readEntries answers a batch at a time (a hundred in Chrome) until empty.
    for (;;) {
      const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) break;
      for (const child of batch) await walk(child, `${prefix}${entry.name}/`);
    }
  };
  for (const root of roots) await walk(root, "");
  return out;
}

// --- compiling --------------------------------------------------------------------

// While a compile runs, the Compile button is its Stop: Overleaf keeps the two
// in one place, and a second compile cannot start anyway.
$("compile").addEventListener("click", () => {
  // The boot's quiet look (showLastPdf()) is not a compile to stop: the click
  // is the compile, run when the look ends.
  if (state.compiling && !state.compileQuiet) stopCompile();
  else runCompile();
});

/**
 * Stop the running compile. The token reaches only the compile's own
 * commands (cancellable() in src/guest/runner.js): the pass in flight gets
 * Ctrl+C, the rest are refused. A package install the compile started runs
 * to its end -- apk interrupted halfway leaves a broken database -- and the
 * compile stops at its next command after it.
 */
function stopCompile() {
  const token = state.compileToken;
  if (!token || token.requested) return;
  token.requested = true;
  state.compileAgain = false;
  // BusyTeX is one synchronous call inside its worker: the token cannot reach
  // it, so stopping means terminating the worker (the next compile reloads it
  // from the HTTP cache). The backend is the one this compile started with;
  // changing the menus mid-compile must not point Stop at another engine.
  if (state.compileBackend === "busytex") busytexCompiler.stop();
  // A compile's biber is another worker the token cannot reach; stop rejects
  // the wait and the compile ends without writing a .bbl.
  pageBiber?.stop();
  $("compile").disabled = true;
  $("compile").textContent = "Stopping…";
  $("compilestate").textContent = "stopping…";
}

/**
 * Compile from scratch -- Overleaf's "Recompile from scratch": the main
 * document's auxiliary files go first (project.js cleanable() says which;
 * its PDF and a hand-made .bbl stay), so nothing an earlier compile left in
 * them can be what breaks this one.
 *
 * Not its preamble format. A format that makes a pass fail is already found
 * out and dropped by the pass itself (compile.js: the pass runs again
 * without it), and one that works holds the preamble, not anything a compile
 * wrote: removing it bought nothing and cost every pass of the compile from
 * scratch its preamble -- 377 s for the ETSII template's first pass without
 * it, 335 s with it, measured on a user's machine.
 *
 * From scratch a document with contents lists and a bibliography takes three
 * passes where a recompile takes one, so when the last compile was long the
 * reader is told what is about to be spent and can say no.
 */
$("cleanCompile").addEventListener("click", () => { cleanCompile().catch(report); });

async function cleanCompile() {
  if (state.compiling) return;
  if (!state.booted) {
    if (!state.branchSession) return;
    // GitHub's runner keeps nothing but what the build carries; Clean is its clean build.
    if (engineKind() === "github") {
      state.githubClean = true;
      log("compiling from scratch on GitHub: nothing carried from the last build, on the whole of TeX Live");
      return runCompile();
    }
    if (engineKind() === "wasm") {
      busytexCompiler.forget(jobName());
      log("compiling from scratch in the tab: nothing carried from the last compile");
      return runCompile();
    }
    try { if (!await needMachine("a compile from scratch")) return; } catch (err) { report(err); return; }
  }
  const job = jobName();
  const last = state.lastResult && state.lastResult.job === job ? state.lastResult : null;
  const passMs = last && last.passes && last.passes.length ? Math.max(...last.passes.map((p) => p.ms)) : 0;
  if (passMs > CLEAN_ASK_MS && !confirm(
    `Compile ${job}.tex from scratch? Its last pass took ${Math.round(passMs / 1000)} s, and from scratch ` +
    `a document with a table of contents or a bibliography takes about three passes. ` +
    `Compile recompiles in one pass.`)) return;
  stopWarmup();
  $("cleanCompile").disabled = true;
  try {
    const removed = await guestLock.run(async () => {
      if (state.dirty) await saveNow();
      const removes = projectModule.cleanable(state.files, job);
      if (removes.length) await texFiles.apply(guestRun, state.emulator, { removes });
      for (const path of removes) copies.drop(path);
      await refreshFiles();
      return removes;
    });
    // The tab's engine keeps its own copies of what the last compile wrote
    // (src/tex/busytex.js), and the page the machine compile's digest; from
    // scratch is from scratch there too.
    busytexCompiler.forget(job);
    keepDigest(formatKey(job, $("compiler").value), null);
    // And on GitHub: the next build carries nothing from the last one, and
    // runs on the whole of TeX Live (src/tex/actions.js).
    state.githubClean = true;
    log(removed.length
      ? `removed ${removed.length} auxiliary file${removed.length === 1 ? "" : "s"} of ${job}.tex ` +
        `(${removed.join(", ")}); compiling it from scratch`
      : `${job}.tex has no auxiliary files to remove; compiling it from scratch`);
  } finally {
    $("cleanCompile").disabled = !state.booted;
  }
  await runCompile();
}

/** A last pass longer than this makes Clean ask before it starts. */
const CLEAN_ASK_MS = 30000;

/**
 * A machine compile this slow is the guest's emulated x86 running pdfTeX.
 * BusyTeX runs the same TeX Live 2026 engines as WebAssembly in the tab:
 * the ETSII thesis template (38 pages, TikZ, pgfplots, biblatex) compiled
 * there in 45 s from scratch and 15 s again (busytex.js carries what a pass
 * reads back), where the machine took 4-6 minutes a pass and three passes
 * from scratch, measured on a user's machine and in the smoke test. So after a machine compile longer than this, the PDF pane offers
 * the switch -- once a session, and only when nothing in the compile needs
 * the machine: an engine BusyTeX has, no program run through shell escape,
 * and BusyTeX's assets served. A cross-document xref no longer keeps it
 * back: the tab compiles the other document first (xrefPlanFor()). Taking it is the engine menu's own WASM setting, kept per browser.
 */
const SLOW_MACHINE_MS = 60000;
const tabOffer = { made: false, served: null };

function busytexServed() {
  return tabOffer.served ??= fetch(new URL("busytex.wasm", BUSYTEX_ASSETS), { method: "HEAD" })
    .then((response) => response.ok, () => false);
}

async function offerTab(result, compiler) {
  // state.slowMachineMs: the smoke test's lower threshold, as state.digestAfterMs is.
  if (tabOffer.made || engineKind() !== "machine" || !driverFor(compiler) ||
      !(result.totalMs > (state.slowMachineMs ?? SLOW_MACHINE_MS))) return;
  const shelled = (result.log.shell || []).some((entry) => entry.status === "executed" || entry.status === "allowed");
  if (shelled || !await busytexServed()) return;
  tabOffer.made = true;
  // Declined for this project in this browser (the offer's ×): not again.
  if (tabOfferDeclined()) return;
  showTabOffer(true);
  log(`${result.job}.tex took ${Math.round(result.totalMs / 1000)} s on the machine, whose pdfTeX runs on an ` +
      "emulated x86 processor. \"Compile in the tab\" compiles it with BusyTeX, the same TeX Live as " +
      "WebAssembly in this tab, many times faster on a document like this (its first use downloads about " +
      "340 MB, which the browser keeps)", "warn");
}

/** The offer and its ×, shown and hidden together. */
function showTabOffer(on) {
  $("tryWasm").hidden = !on;
  $("tryWasmNo").hidden = !on;
}

/**
 * The offer declined, per project, in this browser. It had no way to say
 * no: it stayed in the PDF's toolbar for the session unless taken. Kept per
 * project, not per browser, since the answer is usually the document's (a
 * font or a program only the machine has), and another heavy project
 * should still hear it.
 */
const TAB_OFFER_DECLINED = "tex.tabOfferDeclined";
/** This project, as a per-project choice in this browser is kept under (the offer, the Internet switch). */
function projectKey() {
  const host = state.host;
  const branch = currentBranch();
  return host && branch ? `${host.endpoint}/${host.owner}/${host.repo}#${branch}` : null;
}
function tabOfferDeclined() {
  const key = projectKey();
  try { return !!key && rememberedKey(localStorage.getItem(TAB_OFFER_DECLINED), key); } catch { return false; }
}

$("tryWasmNo").addEventListener("click", () => {
  showTabOffer(false);
  const key = projectKey();
  try { if (key) localStorage.setItem(TAB_OFFER_DECLINED, rememberKey(localStorage.getItem(TAB_OFFER_DECLINED), key)); } catch { /* ignore */ }
  log("compiles stay on the machine; this project is not offered the tab's engine again in this browser " +
      "(the engine menu still has it)");
});

$("tryWasm").addEventListener("click", () => {
  showTabOffer(false);
  const compiler = $("compiler").value;
  $("engineKind").value = "wasm";
  $("engineKind").dispatchEvent(new Event("change"));
  // The same engine, where the tab has it (pdfLaTeX, XeLaTeX, LuaLaTeX).
  if (WASM_COMPILERS.some((choice) => choice.value === compiler) && $("compiler").value !== compiler) {
    $("compiler").value = compiler;
    $("compiler").dispatchEvent(new Event("change"));
  }
  runCompile();
});

function compileButton(running) {
  const button = $("compile");
  button.textContent = running ? "Stop" : "Compile";
  button.classList.toggle("primary", !running);
  button.title = running ? "Stop this compile" : "Ctrl+Enter in the editor";
  button.disabled = false;
}

// --- auto-compile ---------------------------------------------------------------

/**
 * Compile after each pause in typing, once the edit is on the disk. The
 * switch is this browser's. Until it is touched, the document decides
 * (autoCompileByDefault()): one the tab compiles in a few seconds compiles
 * by itself, and on the machine, where a compile is tens of seconds and
 * holds it, or on GitHub, which spends the repository's minutes, nothing
 * does unasked. Edits that land while a compile runs ask for one more
 * compile, not one per save.
 */
const AUTO_COMPILE_MS = 4000;
try { $("autoCompile").checked = localStorage.getItem("tex.autoCompile") === "1"; } catch { /* ignore */ }
$("autoCompile").addEventListener("change", () => {
  try { localStorage.setItem("tex.autoCompile", $("autoCompile").checked ? "1" : "0"); } catch { /* ignore */ }
  log(`auto-compile ${$("autoCompile").checked ? "on: each saved edit compiles" : "off"}`);
});

/**
 * Stop on first error, as Overleaf offers it: every engine stops at the
 * first error (the machine's passes and GitHub's latexmk with
 * -halt-on-error, latexmk without -f; BusyTeX's XeTeX runs, its pdfTeX
 * runs always halting already), so the error shows sooner, with no PDF.
 * Off by default, kept in this browser like auto-compile.
 */
try { $("haltOnError").checked = localStorage.getItem("tex.haltOnError") === "1"; } catch { /* ignore */ }
$("haltOnError").addEventListener("change", () => {
  try { localStorage.setItem("tex.haltOnError", $("haltOnError").checked ? "1" : ""); } catch { /* ignore */ }
  log(`stop on first error ${$("haltOnError").checked ? "on: a compile stops at its first error, with no PDF" : "off: TeX goes on past errors"}`);
});
const haltOnError = () => $("haltOnError").checked;

/** What a compile says about compiling by itself, in a browser that never touched the switch. */
function autoCompileByDefault(result, backend) {
  // An answer without a compile says nothing of how long one takes.
  if (result.upToDate) return;
  try { if (localStorage.getItem("tex.autoCompile") !== null) return; } catch { return; }
  const box = $("autoCompile");
  const quick = backend === "busytex" && result.totalMs <= AUTO_COMPILE_MS;
  if (quick && !box.checked && result.pdf && !result.log.errors.length) {
    box.checked = true;
    log(`this document compiles in ${(result.totalMs / 1000).toFixed(1)} s in the tab, so it now compiles by itself when typing pauses ` +
      "(Auto compile, in Compile's options, turns it off)", "ok");
  } else if (box.checked && (backend !== "busytex" || result.totalMs > 2 * AUTO_COMPILE_MS)) {
    box.checked = false;
    log("compiles take longer now, so this document no longer compiles by itself (Auto compile, in Compile's options, turns it on)");
  }
}

function autoCompileAfterSave() {
  if (!$("autoCompile").checked || !(state.booted || state.branchSession) || !state.mainDoc) return;
  if (state.compiling) { state.compileAgain = true; return; }
  runCompile({ auto: true });
}

async function runCompile({ onlyIfCurrent = false, auto = false } = {}) {
  if (!state.booted) {
    if (!state.branchSession || onlyIfCurrent) {
      if (!onlyIfCurrent) status("Boot a machine first.", "bad");
      return;
    }
    // GitHub and the tab's engine compile without the machine (a branch session).
    if (engineKind() === "machine") {
      try { await needMachine("a compile on the machine"); } catch (err) { report(err); return; }
    }
  }
  if (state.compiling) {
    // The boot's own look for a PDF that is still current (showLastPdf())
    // takes a fraction of a second; a click that lands inside it is a compile
    // asked for, not one already running, and it runs once that look is done.
    if (state.compileQuiet && !onlyIfCurrent) state.compileAfterCheck = true;
    return;
  }
  state.compiling = true;
  state.compileQuiet = onlyIfCurrent;
  const token = { requested: false };
  state.compileToken = token;
  if (!onlyIfCurrent) compileButton(true);
  let release = null;
  // The job a preamble dump is owed for, once this compile lets go; or the
  // job whose format this compile loaded cleanly, for the browser to keep.
  let dumpAfter = null;
  let keepAfter = null;
  try {
    // A sync or a terminal command may hold the guest; the compile waits its
    // turn rather than running passes between their commands. The warm-up
    // is not worth a wait: it stops.
    stopWarmup();
    if (guestLock.busy && !onlyIfCurrent) $("compilestate").textContent = "waiting for the machine…";
    release = await guestLock.acquire();
    if (token.requested) throw new CancelledError("compile");
    if (!onlyIfCurrent) {
      $("compilestate").textContent = "compiling…";
      // A compile is work: the idle machine sync waits for it to finish.
      planner.activity();
    }
    if (state.dirty) await saveNow();
    const wasm = engineKind() === "wasm";
    const github = engineKind() === "github";
    const compiler = $("compiler").value;
    if (onlyIfCurrent && (wasm || github)) return;
    // The WASM engine needs the project, not the guest's tools: no chroot, no
    // distribution probe, no fontconfig. The machine still holds the files, so
    // the boot above and the save stay. A compile the in-browser engine fails
    // on comes here too, and runs on the machine instead (below).
    const prepareMachine = async () => {
      if (!state.chrootReady) await ensureChroot();
      if (!state.provisioned) {
        const ready = await hasTexlive();
        if (!ready) throw new Error("this machine has no TeX yet: press Install TeX");
        state.provisioned = true;
      }
      if (!state.engines) await probeCompilers();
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
    };
    if (!wasm && !github) await prepareMachine();

    // The look at boot changes nothing, so it leaves a sync that is due alone.
    if (!onlyIfCurrent) clearTimeout(state.syncTimer);

    let backend = github ? "github" : wasm ? (driverFor(compiler) ? "busytex" : null) : "machine";
    if (wasm && !backend) throw new Error(
      `the WASM engine does not run ${compiler}; choose pdfLaTeX or XeLaTeX (BusyTeX)`
    );
    state.compileBackend = backend;
    const job = jobName();
    if (job !== "main" && !onlyIfCurrent) log(`compiling ${job}.tex, the main document`, "ok");
    if (!onlyIfCurrent) keepSettings(compiler);
    // The machine's chain makes its own xref files (src/tex/compile.js).
    const xref = github || wasm ? await xrefPlanFor(job) : [];
    if (xref.length && !onlyIfCurrent) {
      const others = [...new Set(xref.map((x) => `${x.job}.tex`))];
      log(`${job}.tex reads labels from ${others.join(", ")}: ${github ? "GitHub" : "the tab"} compiles ${others.length > 1 ? "them" : "it"} first`);
    }
    if (!wasm && compiler !== DEFAULT_COMPILER && !onlyIfCurrent) {
      log(`the compiler menu selects ${compiler}; it runs instead of pdflatex`);
    }

    // The compile's own runner: a Stop reaches its commands and nobody else's.
    // The WASM engine gets the same runner and emulator, so a Stop lands
    // between the share's file reads even though the engine run itself is one
    // synchronous call it cannot interrupt.
    let result;
    if (github) {
      try {
        result = await githubCompile();
      } catch (err) {
        // A build that failed on GitHub's side -- the run failing, or no
        // PDF in time -- is not the document's fault, so the machine
        // compiles it instead, as for a BusyTeX crash. A setup problem (no
        // workflow, no right to run one) and a Stop are answers of their own.
        if (!err.buildFailed || err.cancelled) throw err;
        if (!release) release = await guestLock.acquire();
        await prepareMachine();
        if (state.engines && !state.engines.has(compiler)) throw err;
        log(`the GitHub build failed (${err.message}${err.url ? `; ${err.url}` : ""}): ` +
            `compiling with the machine's ${compiler} instead`, "warn");
        backend = "machine";
        state.compileBackend = "machine";
        result = await machineCompile();
      }
    } else if (wasm) {
      state.tabTree = state.booted ? machineTree(token, { progname: compiler }) : pageTree();
      try {
        result = await busytexCompiler.compile(cancellable(guestRun, token), state.emulator, {
          job,
          compiler,
          // Looked up as the engine running would: XeTeX-only files sit
          // under tex/xelatex/ (files.js treeFiles()).
          tree: state.tabTree,
          // Its results are this project's, kept for the next compile and
          // the next session.
          keep: { scope: formatScope(), stamp: state.tabTree.stamp },
          // Without the machine, the page's copy of the branch's files (a branch session).
          source: state.booted ? null : sessionSource(),
          xref,
          haltOnError: haltOnError(),
          // Only the open chapter, when asked and when it is one.
          onlyPath: $("onlyChapter").checked ? state.currentFile : null,
          // A .bcf makes BusyTeX's compile hand the job to the page's biber;
          // the engine's own biber flattens nested .bib paths.
          biber: { run: (request) => biberRunner().run(request) },
          onStep: (e) => {
            if (e.type === "asset" || e.type === "ready") busytexAssetStep(e);
            if (e.type === "xref-build") {
              log(`compiled ${e.job}.tex for its labels: ${e.labels} in ${e.ms} ms` +
                  (e.errors ? `, ${e.errors} error${e.errors > 1 ? "s" : ""}` : ""), e.labels ? "ok" : "warn");
            }
            if (e.type === "engine") {
              $("compilestate").textContent = "compiling.";
              log(`BusyTeX ready: ${e.driver}, ${plural(e.files, "project file")}`);
            }
            if (e.type === "kept") {
              log(`starting from what this browser kept of an earlier session's last compile (${plural(e.files, "file")}: labels, contents, bibliography)`);
            }
            if (e.type === "tree" && e.files.length) {
              // A font package is hundreds of files: the sources are named, the rest counted.
              const named = e.files.filter((name) => /\.(?:sty|cls|bst|bib|tex|def|cfg)$/i.test(name));
              const rest = e.files.length - named.length;
              log(`BusyTeX takes ${named.join(", ") || "files"}${rest ? ` and ${rest} font and support files` : ""} ` +
                  (state.booted
                    ? "from the machine -- its TeX tree, or a mirror container unpacked in its memory -- which its packs lack"
                    // Without the machine, pageTree(): TeX Live's mirror, unpacked in this tab or kept by this browser.
                    : "from TeX Live's mirror, which its packs lack") +
                  (e.missing ? `; the log named ${e.missing.join(", ")} missing, so it compiles again` : ""));
            }
            if (e.type === "fonts" || (e.type === "tree" && e.families && e.families.length)) {
              for (const { family, files } of e.families) log(`BusyTeX sets ${family} from its files: ${files.join(", ")}`);
            }
            if (e.type === "format" && e.state === "ready") {
              log(`the preamble is loaded ready-made from now on, checked to give the same PDF: about ${(e.saves / 1000).toFixed(1)} s less a run`);
            }
            if (e.type === "pass") {
              // The engine runs BusyTeX made, and those its worker left out
              // as repeats of the run before (src/tex/busytex-runs.js).
              const runs = e.runs == null ? "" : `; ${e.runs} engine run${e.runs === 1 ? "" : "s"}` +
                (e.skipped ? `, ${e.skipped} left out (${e.skipped === 1 ? "it" : "each"} would have repeated the one before)` : "");
              log(`compile: ${e.ms} ms, ${e.errors
                ? `${e.errors} error${e.errors > 1 ? "s" : ""}`
                : "no errors"}${runs}`);
            }
          }
        });
      } catch (err) {
        // The engine failing -- its worker crashing, throwing, or going
        // silent -- is not the document's fault, so the machine's own
        // compiler compiles the document instead, whatever it uses. A
        // machine without that compiler leaves the failure as the answer.
        if (!err.engineCrashed || err.cancelled) throw err;
        // The machine's compiler is the fallback; a session without the machine says so instead.
        if (!state.booted) {
          throw new Error(`BusyTeX failed on this document (${err.reason}), a fault inside the engine; ` +
            "the machine's own compiler can compile it: choose it in the engine menu, which starts the machine");
        }
        await prepareMachine();
        if (state.engines && !state.engines.has(compiler)) throw err;
        log(`BusyTeX failed on this document (${err.reason}), a fault inside the engine: ` +
            `compiling it with the machine's ${compiler} instead`, "warn");
        backend = "machine";
        state.compileBackend = "machine";
        result = await machineCompile();
      }
    } else result = await machineCompile();
    if (!result) return;

    // GitHub's runner (src/tex/actions.js) compiles the branch, not the disk:
    // the project lane puts this tab's edits there first, and the build's
    // PDF, log and synctex come back from <branch>-pdf and are written onto
    // the disk, where the viewer, Download and the machine lane find them as
    // they find every engine's. The guest is let go for the build -- the
    // sync takes it, and a minute of network needs none -- and held again
    // for the write. Every build starts from the branch's project/, which
    // holds no build outputs, so each is a compile from scratch; latexmk
    // runs as many passes, bibtex or biber as it takes.
    async function githubCompile() {
      release();
      release = null;
      await pushForBuild(token);
      const builder = await actionsBuilder();
      // The build force-pushes <branch>-pdf: asked once a session that it is
      // a build's and not a project of that name (pdfRefProblem()).
      const pdfKey = `${state.host.owner}/${state.host.repo}#${currentBranch()}`;
      if (state.pdfRefChecked !== pdfKey) {
        const problem = await pdfRefProblem(state.host, currentBranch());
        if (problem) throw new BuildError(problem, { kind: "setup" });
        state.pdfRefChecked = pdfKey;
      }
      const clean = !!state.githubClean;
      state.githubClean = false;
      const started = Date.now();
      // Nothing changed since the last build of this document (the same
      // project files, main document, compiler and image, and it worked):
      // its PDF is this compile's, read back from <branch>-pdf in a couple of
      // round trips, where a dispatch was a whole build. Clean always builds.
      $("compilestate").textContent = "GitHub: checking the last build…";
      const reused = await builder.lastBuildIfCurrent({ branch: currentBranch(), main: `${job}.tex`, compiler, xref, clean, halt: haltOnError() })
        .catch((err) => { log(`GitHub build: the last build could not be checked (${err.message}); building`, "warn"); return null; });
      if (token.requested) throw new CancelledError("compile");
      let out = reused;
      if (reused) {
        log(`GitHub build: nothing changed since the last build of ${job}.tex (${reused.record.build})` +
            (reused.record.latexmk === 0 ? "" : ", which ended with errors a new build would repeat") +
            `; its PDF and log, no new build (Clean compiles again)`, "ok");
      } else {
        const fresh = await ensureWorkflow(builder);
        if (token.requested) throw new CancelledError("compile");
        $("compilestate").textContent = "GitHub: starting…";
        const words = {
          queued: "GitHub: waiting for a runner…",
          running: "GitHub: compiling…",
          fetching: "GitHub: fetching the PDF…"
        };
        out = await builder.build({
          branch: currentBranch(), main: `${job}.tex`, compiler, fresh, clean, xref, halt: haltOnError(),
          cancelled: () => token.requested,
          onStep: (e) => {
            if (!token.requested) $("compilestate").textContent = words[e.type] || "GitHub…";
            log(`GitHub build: ${e.type === "queued" ? "waiting for a runner" : e.type === "running"
              ? "compiling on the runner" : "fetching its outputs"}${e.url ? ` (${e.url})` : ""}`);
          }
        }).catch((err) => {
          // A workflow older than the page, kept when the update was declined:
          // the next compile asks again (ensureWorkflow()), as the error says.
          if (err.outdated) builder.ready = false;
          throw err;
        });
      }
      const ms = Date.now() - started;
      release = await guestLock.acquire();
      if (token.requested) throw new CancelledError("compile");
      const writes = [];
      if (out.pdf) writes.push({ path: `${job}.pdf`, bytes: out.pdf });
      if (out.log) writes.push({ path: `${job}.log`, bytes: new TextEncoder().encode(out.log) });
      if (out.synctex) writes.push({ path: `${job}.synctex.gz`, bytes: out.synctex });
      // Onto the disk, where every engine's outputs go; a branch session has none.
      if (writes.length && state.booted) await texFiles.apply(cancellable(guestRun, token), state.emulator, { writes });
      const parsed = parseTexLog(out.log);
      const exit = out.record.latexmk;
      if (!out.pdf && !parsed.errors.length) {
        parsed.errors.push({
          message: `latexmk exited with code ${exit} and wrote no PDF; the log has the first failure.`,
          file: null, line: null, context: ""
        });
      }
      let synctex = null;
      if (out.synctex) {
        try { synctex = await parseSynctex(out.synctex); } catch { synctex = null; }
      }
      const runner = out.record.ms || {};
      const s = (value) => value == null ? "?" : (value / 1000).toFixed(1);
      const record = out.record;
      const tree = record.tree === "own" ? (record.whole
        ? "the repository's own copy of TeX Live, which lacked something, then the whole of it"
        : "the repository's own copy of TeX Live")
        : record.tree === "whole" ? "the whole of TeX Live" : "TeX Live's image";
      // What the copy lacked, each named once (TeX says it twice, latexmk
      // once more as 'x'), and the fallback's time apart: the whole of TeX
      // Live's restore was reported as part of "the compile" (93.6 s, 80 s
      // of it the restore, on a thesis that wanted appendix.sty).
      const lacked = [...new Set((record.lacked || []).map((line) => (line.match(/[`']([^'`]+)'|"([^"]+)"|file ([^\s)'"`]+)/) || [])
        .slice(1).find(Boolean) || line.trim()))].slice(0, 3);
      // The packages it lacked, fetched into the copy one by one instead of
      // the whole tree (the workflow's packages.js), and the time that took.
      const packages = (record.packages || []).length
        ? `; it lacked ${lacked.join(", ") || "something"}, so ${record.packages.join(", ")} ${record.packages.length > 1 ? "were" : "was"} ` +
          `fetched in ${s(runner.packages)} s and kept for the next build` : "";
      // A build whose errors left no PDF (pdfLaTeX's fatal ones) says so:
      // "to the PDF" read as though there were one.
      const to = out.pdf ? "the PDF" : "its outputs, no PDF";
      if (out.reused) log(`GitHub build: the last build's PDF read back in ${s(ms)} s (latexmk exit ${exit} then)`, "ok");
      else if (record.whole && runner.whole != null) log(`GitHub build: ${s(ms)} s from the dispatch to ${to}; on the runner, ` +
          `the repository's own copy of TeX Live in ${s(runner.pull)} s lacked ${lacked.join(", ") || "something"} ` +
          `(found in ${s(runner.first)} s), the whole of TeX Live was restored in ${s(runner.whole)} s, and the compile on it ` +
          `took ${s(runner.compile)} s (latexmk exit ${exit}; ${record.texlive || "TeX Live"}` +
          (record.carried ? `; ${plural(record.carried, "file")} carried from the last build` : "") + ")" +
          (out.url ? `; ${out.url}` : ""), exit === 0 ? "ok" : "warn");
      else log(`GitHub build: ${s(ms)} s from the dispatch to ${to}; on the runner, ${tree} in ${s(runner.pull)} s ` +
          `and the compile ${s(runner.compile == null ? null : runner.compile - (runner.packages || 0))} s (latexmk exit ${exit}; ` +
          `${record.texlive || "TeX Live"}${packages}` +
          (record.carried ? `; ${plural(record.carried, "file")} carried from the last build` : "") +
          (record.stateRetry ? ", which broke it, so it ran again from the sources" : "") +
          (record.clean ? "; from scratch" : "") + ")" +
          (out.url ? `; ${out.url}` : ""), exit === 0 ? "ok" : "warn");
      for (const x of record.xref || []) {
        log(`GitHub build: ${x.file} from ${x.job}.aux, ${plural(x.labels, "label")}` +
            (x.latexmk ? ` (latexmk exit ${x.latexmk} on ${x.job}.tex)` : ""), x.labels ? "ok" : "warn");
      }
      const code = exit === 0 ? 0 : 1;
      return {
        job,
        compiler: "github",
        backend: "github",
        engine: compiler,
        passes: [{ pass: 1, ms: runner.compile ?? ms, code, runs: latexmkRuns(out.latexmk) }],
        // latexmk's account of its passes and tools, then TeX's own log.
        rawLog: `${out.latexmk}\n${out.log}`,
        log: parsed,
        pdf: out.pdf,
        dvi: null,
        synctex,
        stale: false,
        converged: code === 0 && !parsed.errors.length,
        bibtex: null, convert: null, installs: [], xrefs: [], tools: [],
        build: out.record,
        buildUrl: out.url,
        totalMs: ms
      };
    }

    // The machine's chain: the menu's choice, or the fallback for a document
    // the in-browser engine failed on. First, whether its last compile is
    // still the answer: nothing changed since one that ended with nothing
    // owed, and its PDF on the disk is what the passes would write again --
    // no pass, no format restored (compile.js upToDate()). A digest the disk
    // no longer matches is dropped, so the compiles after it do not ask.
    // Then a preamble format this job can load, checked against the sources
    // now; without one, the stock format's uncompressed copy.
    async function machineCompile() {
      const key = formatKey(job, compiler);
      const digest = keptDigest(key);
      if (digest) {
        const kept = await upToDate(cancellable(guestRun, token), state.emulator, { job, compiler, digest });
        if (kept) return kept;
        keepDigest(key, null);
      }
      // The look at boot answers only from the disk; anything else is a
      // compile nobody asked for.
      if (onlyIfCurrent) return null;
      const format = await usablePreamble(job, compiler);
      const baseFormat = format ? null : await usableBase(compiler);
      return compile(cancellable(guestRun, token), state.emulator, {
        job,
        compiler,
        autoInstall: await autoInstaller(),
        // The machine has no biber; the page runs BusyTeX's for a .bcf.
        biber: { run: (request) => biberRunner().run(request) },
        format,
        baseFormat,
        haltOnError: haltOnError(),
        // A compile this long that ends with nothing owed is digested for
        // the next one (above); the smoke test lowers it for the starter.
        digestAfterMs: state.digestAfterMs ?? DIGEST_AFTER_MS,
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
          if (e.type === "bibtex") log(`${dep}bibtex${e.name ? ` ${e.name}` : ""}: ${e.ms} ms, exit ${e.code}`);
          if (e.type === "xref-build") {
            log(`compiling ${e.job}.tex first: ${e.file} is missing or out of date`);
          }
          if (e.type === "xref") {
            log(`${e.file}: ${plural(e.labels, "label")} from ${e.from}.aux for ${e.reader}.tex`, "ok");
          }
          if (e.type === "xref-failed") {
            log(`${e.file} could not be built from ${e.job}.tex: ` +
                `pointers into it print ?? until it compiles` +
                (e.message ? ` (${e.message})` : ""), "warn");
          }
          if (e.type === "convert") {
            log(`${e.engine}: ${e.ms} ms, exit ${e.code}` +
                (e.code === 0 ? ": the DVI became a PDF" : ""), e.code === 0 ? "" : "warn");
          }
          if (e.type === "installed") {
            const what = e.added.length
              ? `${e.added.length} installed`
              : "already on the disk";
            log(`${e.packages.join(", ")} for ${e.files.join(", ")}: ${what}`,
                e.added.length ? "ok" : "");
          }
          if (e.type === "missing") {
            log(`nothing in this image provides ${e.files.join(", ")}`, "warn");
          }
          if (e.type === "install-failed") {
            log(`installing ${e.packages.join(", ")} failed: ${e.message}`, "bad");
          }
          if (e.type === "biber-browser") {
            log(`${dep}biber: running BusyTeX's WASM copy in this browser ` +
                "(its module is fetched once and kept by the browser)");
          }
          if (e.type === "biber-browser-failed") {
            const hint = /404|failed to load|NetworkError|importScripts|biber\.js/i.test(e.message)
              ? " (node spikes/tex/busytex.mjs installs BusyTeX's biber; then reload)"
              : "";
            log(`${dep}biber could not run in this browser: ${e.message}${hint}` +
                (e.output ? `\n${e.output}` : ""), "warn");
          }
          if (e.type === "tool") {
            log(`${dep}${e.tool}${e.browser ? " (in this browser)" : ""}: ` +
                `${e.ms} ms, exit ${e.code}`, e.code === 0 ? "" : "warn");
          }
          // Any between-passes tool the shell could not find, with what the
          // machine has of it; a command that is there and still exited 127
          // could not find a program of its own.
          if (e.type === "tool-missing") {
            const reason = machineReason(e.program, e.found) || (e.found && e.found.path
              ? `${e.program} exited 127: a program it runs is not on the machine`
              : `the machine has no ${e.program}`);
            log(`${dep}this document needs ${e.tool}, and ${reason}`, "warn");
          }
          if (e.type === "tool-unchanged") {
            log(`${dep}${e.tools.join(", ")} wrote the same ${e.outputs.map((x) => `.${x}`).join(", ")} ` +
                "the last compile left, so no pass is owed for it");
          }
          if (e.type === "tool-rerun") {
            log(`${dep}pass ${e.pass} changed the ${e.inputs.map((x) => `.${x}`).join(", ")} ` +
                "the tools read, so they run again and one more pass follows");
          }
          if (e.type === "read-back") {
            log(`${dep}pass ${e.pass} rewrote ${e.files.join(", ")}, which the next pass typesets ` +
                "(LaTeX does not say so), so one more pass follows");
          }
          if (e.type === "stale") {
            log(`${dep}${e.file} was not rewritten by this compile, so it is not shown as this compile's`, "warn");
          }
          if (e.type === "unresolved") {
            const names = [...e.references, ...e.citations];
            log(`${dep}pass ${e.pass} left ${names.length} undefined (${names.slice(0, 5).join(", ")}` +
                `${names.length > 5 ? ", …" : ""}) and changed nothing a further pass would read, ` +
                "so none was run: the labels or keys are missing from the sources", "warn");
          }
        }
      });
    }

    state.lastResult = result;
    if (panel.tab === "log") renderRawLog();

    // What the next machine compile of this document compares against: this
    // one's digest, or none once its outputs moved without one.
    if (result.upToDate && backend === "busytex") {
      log(`nothing changed since ${result.job}.tex's last compile in the tab, which ended with nothing owed: ` +
          `its PDF${result.earlier ? ", kept by this browser from an earlier session," : ""} is this compile's ` +
          `(checked in ${(result.totalMs / 1000).toFixed(1)} s, no engine run; Clean compiles it from scratch)`, "ok");
    } else if (result.upToDate) {
      log(`nothing in the project or the machine's TeX tree changed since ${result.job}.tex's last compile, ` +
          `which ended with nothing owed: its PDF on the disk is this compile's (checked in ` +
          `${(result.totalMs / 1000).toFixed(1)} s, no pass run; Clean compiles it from scratch)`, "ok");
    } else if (backend === "machine") {
      keepDigest(formatKey(job, compiler), result.digest || null);
    }

    // The preamble format, judged by this compile: one that made a pass fail
    // is dropped and its preamble not dumped again; a clean compile that did
    // not have one asks for it, for next time.
    if (result.format && result.format.rejected) {
      state.preambleRefused.add(`${compiler}\n${state.preamble?.text ?? ""}`);
      // Remembered past this session: the same preamble fails the same way.
      if (formatStore) {
        formatStore.put({ key: formatKey(job, compiler), text: state.preamble?.text ?? "", refused: true, savedAt: Date.now() })
          .catch(() => {});
      }
      state.preamble = null;
      log("the preamble format made a pass fail and was dropped; compiles read the preamble as before", "warn");
    } else if (result.format?.used) {
      if (!result.log.errors.length) keepAfter = { job, compiler };
    } else if (backend === "machine" && !result.upToDate && !result.log.errors.length &&
               preambleModule.formatEligible({ job, compiler })) {
      dumpAfter = { job, compiler };
    }
    // A compile nobody clicked for does not put its errors in the PDF's
    // place: half a command typed is most of them.
    showDiagnostics(result.log, result.job, { pdf: !!result.pdf, fresh: !auto || !!result.pdf });
    showPasses(result);
    autoCompileByDefault(result, backend);
    if ($("onlyChapter").checked) {
      if (result.only) {
        log(`only ${result.only}.tex was compiled; the other chapters keep the numbers of their last compile`);
      } else {
        log(backend === "busytex"
          ? `${state.currentFile || "the open file"} is not a chapter ${job}.tex includes with \\include, so all of it was compiled`
          : "only the tab's engine compiles one chapter alone, so all of the document was compiled", "warn");
      }
    }
    // The panel leaves rerun requests out -- the chain acts on them -- but one
    // the last pass still made means the pass ceiling came first, and the
    // PDF may be a pass behind (a longtable's widths, a biblatex label).
    const pending = backend === "machine" && !result.log.errors.length &&
      result.log.warnings.find((w) => w.kind === "rerun");
    if (pending) {
      log(`the last of ${plural(result.passes.length, "pass", "passes")} still asked for another (${pending.message}); ` +
          "the chain stops at its ceiling, so compile again for one more", "warn");
    }

    // Some failures are not about the machine. A package that needs XeTeX or
    // LuaTeX cannot run under pdflatex at all and no install changes that, so
    // the console says what the fix is instead of leaving the fatal error as
    // the last word (log.js engineMismatch(): any package, by its own error).
    const unicodeOnly = engineMismatch(result.log);
    if (unicodeOnly.length) {
      log(`${unicodeOnly.join(", ")} need${unicodeOnly.length > 1 ? "" : "s"} XeLaTeX or LuaLaTeX, not pdfLaTeX: ` +
          "the compiler menu offers those engines where the machine carries them", "warn");
    }
    // A program the document runs through shell escape that did not run: the
    // console shows only the shell's "not found", so the log's runsystem
    // lines and what the machine has of them (result.programs) name it, and why.
    if (result.log.errors.length || !(result.pdf || result.dvi)) {
      for (const note of shellEscapeNotes(result.log, result.programs)) log(note, "warn");
    }

    // A DVI engine converts through dvipdfmx when the machine carries it --
    // the same move as Overleaf's LaTeX option, whose latexmk rule is -pdfdvi.
    // Without a PDF the DVI itself is what Download hands over. The exit code
    // says why there is none: 127 is the shell finding no such program, and
    // anything else the converter's own failure, in its own words.
    if (result.dvi && !result.pdf) {
      const convert = result.convert || {};
      const converter = convert.engine || "the converter";
      log(convert.code === 127
        ? `latex wrote a DVI and the machine has no ${converter} to turn it into a PDF; Download saves the DVI`
        : `latex wrote a DVI and ${converter} could not turn it into a PDF` +
          (convert.code != null ? ` (exit ${convert.code}${convert.output ? `: ${convert.output}` : ""})` : "") +
          "; Download saves the DVI", "warn");
    }

    // A compile that wrote no PDF leaves the last good one on screen, said to
    // be the last good one, with the synctex that belongs to it -- the way
    // Overleaf keeps the previous preview beside a failed compile. Download
    // and Publish follow this compile only: a stale PDF is never handed on.
    if (result.pdf) {
      state.lastGood = { pdf: result.pdf, synctex: result.synctex, job: result.job, at: new Date() };
      state.pdfs.set(result.job, { result, at: state.lastGood.at });
      state.synctexDoc = result.synctex;
      pdfNotice(result.only ? `Only ${result.only}.tex is compiled here, with the rest of the document's numbers.` : null);
      await showPdf(result.pdf);
    } else if (state.lastGood && state.lastGood.job === result.job) {
      state.synctexDoc = state.lastGood.synctex;
      pdfNotice(`This compile wrote no PDF. Showing the last one, from ` +
                `${state.lastGood.at.toLocaleTimeString()}.`);
    } else {
      state.synctexDoc = null;
      pdfNotice("This compile wrote no PDF.");
      await showPdf(null);
    }
    state.shownJob = result.job;

    const pages = result.log.pages === null ? "no pages" : `${result.log.pages} ${result.log.pages === 1 ? "page" : "pages"}`;
    const errors = result.log.errors.length;
    const cites = result.log.citations.length;
    $("compilestate").textContent = errors
      ? `${errors} error${errors > 1 ? "s" : ""}`
      : result.upToDate ? `${pages}, up to date` : `${pages} in ${(result.totalMs / 1000).toFixed(1)} s`;
    status(errors
      ? `Compiled with ${errors} error${errors > 1 ? "s" : ""}.`
      : (result.upToDate ? `Up to date: ${pages}, nothing changed since the last compile.`
        : `Compiled: ${pages}, ${(result.totalMs / 1000).toFixed(1)} s.`) +
        (cites ? ` ${cites} citation${cites > 1 ? "s" : ""} still undefined.` : ""),
      errors ? "bad" : cites ? "warn" : "ok");
    // One chapter is no document to publish.
    enable(["publish"], !!result.pdf && !result.only);
    enable(["downloadPdf"], !!result.pdf || !!result.dvi);
    enable(["showInPdf"], !!state.synctexDoc);
    // A slow machine compile is offered the tab's engine (offerTab()).
    if (backend === "machine") offerTab(result, compiler).catch(() => {});

    // An up-to-date answer wrote nothing: no file to show, nothing to sync --
    // unless the tab's put its PDF back over another's on the machine's disk.
    if (!result.upToDate || result.wrote) {
      // What the compile wrote besides its build outputs -- xref-*.tex,
      // pdfa.xmpi -- joins the project lane, and the tree shows it.
      await reconcileOpenFile(await refreshFiles());

      // The disk just changed under the compile's feet; put the result on the branch.
      scheduleSync();
    }
  } catch (err) {
    if (onlyIfCurrent) {
      // Only a look: the click compiles, and says what went wrong then.
      if (!err.cancelled) log(`could not tell whether the last PDF is current (${err.message})`, "warn");
    } else if (err.cancelled) {
      log("compile stopped", "warn");
      status("Compile stopped.", "warn");
      $("compilestate").textContent = "stopped";
      // A stopped pass may still have written files; the tree and the lane
      // hear about them now rather than at the next refresh.
      if (release) await refreshFiles().catch(() => {});
    } else {
      report(err);
      $("compilestate").textContent = "failed";
    }
  } finally {
    release?.();
    state.compiling = false;
    state.compileToken = null;
    state.compileBackend = null;
    state.compileQuiet = false;
    compileButton(false);
    // A click that came during the boot's look compiles now.
    if (state.compileAfterCheck) {
      state.compileAfterCheck = false;
      setTimeout(() => runCompile(), 0);
    } else if (state.compileAgain) {
      // Edits saved while this compile ran asked for one more.
      state.compileAgain = false;
      if ($("autoCompile").checked) setTimeout(() => runCompile({ auto: true }), 0);
    } else if (dumpAfter) {
      // The next compile's preamble, dumped while nobody waits on it.
      buildPreamble(dumpAfter);
    } else if (keepAfter) {
      keepPreamble(keepAfter);
    }
  }
}

/**
 * Before a GitHub build: the branch must hold what the editor shows, since
 * the runner compiles the branch. The project lane commits what this tab
 * owes (a full sync when the branch has no machine yet, syncHeld()); a tab
 * that does not hold the lease cannot write the branch, so it may build
 * only when it owes nothing -- the branch's copy is then the editor's.
 */
async function pushForBuild(token) {
  const owes = () => owedPaths().length > 0 || pendingSaves.size > 0 || state.dirty;
  if (!state.syncable) {
    if (!owes()) return;
    const wait = state.leaseWait;
    throw new Error(`${wait ? `${wait.branch} is held by ${wait.holder}, so` : "This tab does not hold the lease, so"} ` +
      "its edits cannot reach the branch, and GitHub compiles the branch: take over, or choose another engine");
  }
  if (owes() || (state.machine && !state.machine.head)) {
    $("compilestate").textContent = "GitHub: syncing the edits first…";
    await doSync({ lane: "project" });
  }
  if (token.requested) throw new CancelledError("compile");
  if (owes()) {
    throw new Error("the edits did not reach the branch (the console says why), and GitHub compiles the branch: " +
      "compile again once a sync lands, or choose another engine");
  }
}

/** The GitHub engine for this tab's host, with the app's own copy of the workflow. */
let actions = null;
async function actionsBuilder() {
  if (actions && actions.host === state.host) return actions;
  const url = new URL("../tools/actions/tex-compile.yml", import.meta.url);
  const response = await fetch(url, { cache: "no-cache" });
  if (!response.ok) throw new Error(`the app's build workflow did not load (${response.status} from ${url.pathname})`);
  actions = new ActionsBuilder(state.host, { workflow: await response.text(), workflowUrl: url.href });
  actions.ready = false;
  return actions;
}

/**
 * The workflow on the repository's default branch, once a session. Writing
 * it is a commit to the user's repository, and the builds spend its Actions
 * minutes, so it is asked first; an older copy is offered the app's, and
 * kept when declined. Returns whether it was written just now (GitHub may
 * refuse a dispatch for a few seconds after).
 */
async function ensureWorkflow(builder) {
  if (builder.ready) return false;
  const status = await builder.status();
  const repo = `${state.host.owner}/${state.host.repo}`;
  if (status.installed && status.current) { builder.ready = true; return false; }
  // The workflow's old name (rrd-compile.yml): moved to the new one in a
  // single commit, or, declined, built with as it is.
  const question = status.legacy && !status.installed
    ? `GitHub builds now run ${WORKFLOW_PATH}. Move ${LEGACY_WORKFLOW_PATH} in ${repo} to it, ` +
      `as this app's current copy, in one commit on the ${status.defaultBranch} branch?`
    : status.installed
    ? `GitHub builds run ${WORKFLOW_PATH} in ${repo}, and the copy there is not this app's. ` +
      `Replace it on the ${status.defaultBranch} branch` +
      (status.legacy ? `, and remove the old ${LEGACY_WORKFLOW_PATH}, in one commit?` : "?")
    : `GitHub builds need a workflow in ${repo}: this adds ${WORKFLOW_PATH} to its ${status.defaultBranch} branch. ` +
      "Builds run on GitHub Actions, which a private repository pays for in minutes " +
      "(about 2,000 a month on GitHub's Free plan). Add it?";
  if (!confirm(question)) {
    if (status.installed) {
      log(`${WORKFLOW_PATH} in ${repo} is not this app's copy; building with it as it is`, "warn");
      builder.ready = true;
      return false;
    }
    if (status.legacy) {
      log(`building with ${LEGACY_WORKFLOW_PATH} in ${repo} as it is (not moved to ${WORKFLOW_PATH})`, "warn");
      builder.keepLegacy();
      builder.ready = true;
      return false;
    }
    throw new BuildError("GitHub builds need the workflow file: compile again and allow it, or choose another engine",
      { kind: "setup" });
  }
  await builder.install(status);
  log(`${status.legacy ? `moved ${LEGACY_WORKFLOW_PATH} to` : status.installed ? "updated" : "added"} ${WORKFLOW_PATH} on ${repo}@${status.defaultBranch}`, "ok");
  builder.ready = true;
  return true;
}

/**
 * The machine's own TeX tree, for the files BusyTeX's packs lack
 * (src/tex/busytex.js; files.js treeFiles()), looked up as the engine asking
 * would (`progname`: pdflatex or xelatex). Called with the guest held by the
 * compile; the chroot's mounts come back first if a sync took them down.
 *
 * A file that belongs to a font package the machine has installed brings the
 * rest of that package (fontPackageFiles()): its .fd, metrics, fonts and
 * maps, which no source names. A file the machine does not have, from a TeX
 * Live package its index names (planInstall()), comes with the whole package
 * from the mirror's container, unpacked in memory on the machine
 * (files.js containerFiles()) and never installed: installing Lato for the
 * resume wrote 117.5 MB to the branch on the next sync, for a compile that
 * needed the files and not the install. A pack of tracked copies used to
 * carry Lato.
 *
 * `fonts(families)` is the same for a font family a XeLaTeX source names
 * (\setmainfont{Inria Sans}): the family's OpenType and TrueType files, by
 * the owner map (familyFiles()), and nothing more -- the rest of a font
 * package is pdfTeX's metrics and maps.
 *
 * A machine with no distribution or no TeX has nothing to give, and a
 * failure to ask is the same: the compile then reports the missing file, as
 * before. A Stop is a Stop.
 */
/**
 * What machineTree() gives BusyTeX, without the machine (a branch session):
 * a file the packs lack comes from its TeX Live package's container, fetched
 * from the mirror and unpacked in the page (src/tex/xz.js, in a worker), the
 * whole package, as the machine's unpacking gives it. The machine's own tree
 * is not there to ask first, so every such file is a container; a session
 * keeps what it unpacked.
 */
function pageTree({ engine = "BusyTeX" } = {}) {
  const find = async (names, { whole = true } = {}) => {
    const found = new Map();
    try {
      const installer = await autoInstaller();
      if (!installer) return found;
      const plan = planInstall({ map: installer.map, missingFiles: names, installable: installer.unpackable });
      for (const pkg of plan.packages) {
        const entry = installer.entry(pkg);
        if (!entry || !entry.tl || !entry.file) continue;
        try {
          const started = performance.now();
          const { files: unpacked, kept } = await containerInPage(entry.file, installer.indexId);
          for (const [name, data] of unpacked) if (!found.has(name) && (whole || names.includes(name))) found.set(name, data);
          log(`${engine} ${kept ? "took" : "unpacked"} ${entry.file} (${plural(unpacked.size, "file")}) ` +
              `${kept ? "from this browser's copy" : "in this tab"} for ` +
              `${(plan.reasons.get(pkg) || []).join(", ")} (${((performance.now() - started) / 1000).toFixed(1)} s)`);
        } catch (err) {
          tree.incomplete = true;
          log(`unpacking ${entry.file} for ${engine} failed: ${err.message}`, "bad");
        }
      }
    } catch (err) {
      tree.incomplete = true;
      log(`the TeX Live mirror could not be asked for ${names.join(", ")} (${err.message})`, "warn");
    }
    return found;
  };
  const tree = {
    find,
    // Something asked for could not be read, so the compile is no answer to keep.
    incomplete: false,
    // The mirror's index: another one may carry other packages.
    stamp: async () => {
      const installer = await autoInstaller();
      return installer && installer.indexId ? `mirror ${installer.indexId}` : null;
    },
    fonts: async (families) => {
      const installer = await autoInstaller();
      const names = installer ? [...new Set(families.flatMap((family) => familyFiles(installer.map, family)))] : [];
      return names.length ? find(names, { whole: false }) : new Map();
    }
  };
  return tree;
}

/**
 * A container's files: this browser's copy when it has one (src/tex/
 * container-cache.js, keyed by the mirror index's digest, `index`), else
 * fetched and unpacked (src/tex/container-worker.js) and then kept, so a
 * later session does not unpack it again (Lato: about 7 s). Once a session
 * either way. `kept`: it came from the copy.
 */
const unpackedContainers = new Map();
let containerWorker = null;
let containerSeq = 0;
let containerCache;
function containerStore() {
  if (containerCache === undefined) {
    try { containerCache = globalThis.indexedDB ? new ContainerCache(idbContainerStore()) : null; } catch { containerCache = null; }
  }
  return containerCache;
}
function containerInPage(file, index = null) {
  if (!unpackedContainers.has(file)) {
    const pending = (async () => {
      const store = index ? containerStore() : null;
      const copy = store ? await store.get(index, file).catch(() => null) : null;
      if (copy) return { files: copy, kept: true };
      const unpacked = await unpackContainer(file);
      // Kept behind the compile: a store that fails is a session that unpacks again.
      if (store) store.put(index, file, unpacked).catch(() => {});
      return { files: unpacked, kept: false };
    })();
    pending.catch(() => unpackedContainers.delete(file));
    unpackedContainers.set(file, pending);
  }
  return unpackedContainers.get(file);
}

/** A container fetched from the mirror and unpacked in the container worker: name -> bytes. */
async function unpackContainer(file) {
  const bytes = await fetchArrayBuffer(asset(PROFILE.tlnetPackagesUrl) + file, { mirror: true });
  containerWorker ??= new Worker(new URL("../src/tex/container-worker.js", import.meta.url), { type: "module" });
  const id = ++containerSeq;
  return new Promise((resolve, reject) => {
    const listen = ({ data }) => {
      if (data.id !== id) return;
      containerWorker.removeEventListener("message", listen);
      if (data.error) reject(new Error(data.error));
      else resolve(new Map(data.entries));
    };
    containerWorker.addEventListener("message", listen);
    containerWorker.postMessage({ id, bytes }, [bytes]);
  });
}

/** The page's copy of the branch's files, as BusyTeX reads a project (a branch session). */
function sessionSource() {
  const session = state.branchSession;
  return {
    read: async ({ skip }) => {
      const paths = [...session.files].filter((path) => !skip(path)).sort();
      const files = new Map();
      // Eight at a time: the first compile reads the branch's blobs it has not shown yet.
      for (let i = 0; i < paths.length; i += 8) {
        const batch = paths.slice(i, i + 8);
        const bytes = await Promise.all(batch.map((path) => sessionRead(session, path)));
        batch.forEach((path, j) => files.set(path, bytes[j]));
      }
      return { paths, files };
    },
    // The PDF, log and synctex stay in the page: the session has no disk.
    write: async () => {}
  };
}

function machineTree(token, { progname = "pdflatex", engine = "BusyTeX" } = {}) {
  const run = cancellable(guestRun, token);
  const read = (names) => texFiles.treeFiles(run, state.emulator, names, { progname });
  const find = async (names, { whole = true } = {}) => {
    try {
      if (!state.chrootReady) await ensureChroot();
      const found = await read(names);
      const installer = await autoInstaller();
      if (!installer) return found;
      const companions = whole ? fontPackageFiles(installer.map, installer.fontPackage, found.keys())
        .filter((name) => !found.has(name)) : [];
      if (companions.length) for (const [name, bytes] of await read(companions)) found.set(name, bytes);
      const absent = names.filter((name) => !found.has(name));
      const plan = absent.length
        ? planInstall({ map: installer.map, missingFiles: absent, installable: installer.unpackable })
        : { packages: [], reasons: new Map() };
      for (const pkg of plan.packages) {
        // An APK entry is on the disk by definition; only a TeX Live
        // package has a container to unpack.
        const entry = installer.entry(pkg);
        if (!entry || !entry.tl || !entry.file) continue;
        try {
          if (!await preambleModule.ensureFormatDir(run)) throw new Error("no tmpfs over the chroot's /run");
          const onDisk = (await alpineModule.archivesPresent(run, [entry.file])).has(entry.file);
          const bytes = onDisk ? null : new Uint8Array(await fetchArrayBuffer(asset(PROFILE.tlnetPackagesUrl) + entry.file, { mirror: true }));
          const started = performance.now();
          const unpacked = await texFiles.containerFiles(run, state.emulator, { file: entry.file, bytes });
          for (const [name, data] of unpacked) if (!found.has(name) && (whole || names.includes(name))) found.set(name, data);
          log(`${engine} unpacked ${entry.file} (${plural(unpacked.size, "file")}) in memory for ` +
              `${(plan.reasons.get(pkg) || []).join(", ")}, without installing it ` +
              `(${((performance.now() - started) / 1000).toFixed(1)} s)`);
        } catch (err) {
          // What was found still goes to the engine; the log names the rest.
          if (err.cancelled) throw err;
          tree.incomplete = true;
          log(`unpacking ${entry.file} for ${engine} failed: ${err.message}`, "bad");
        }
      }
      return found;
    } catch (err) {
      if (err.cancelled) throw err;
      tree.incomplete = true;
      log(`the machine's TeX tree could not be asked for ${names.join(", ")} (${err.message})`, "warn");
      return new Map();
    }
  };
  const tree = {
    find,
    incomplete: false,
    // An install moves the machine's package databases, and what a compile finds.
    stamp: async () => {
      const [installer, databases] = [await autoInstaller(), await treeStamp(run)];
      return databases ? `machine ${databases} ${installer ? installer.indexId : ""}` : null;
    },
    fonts: async (families) => {
      const installer = await autoInstaller();
      const names = installer ? [...new Set(families.flatMap((family) => familyFiles(installer.map, family)))] : [];
      return names.length ? find(names, { whole: false }) : new Map();
    }
  };
  return tree;
}

/** A line above the PDF saying what it is, or nothing. */
/**
 * The main document's PDF as the disk holds it, shown once a boot is done,
 * the way an editor reopens a project with its last preview -- without a
 * click, and without a pass.
 *
 * When this browser kept the digest of that document's last machine compile
 * (upToDate() in src/tex/compile.js) and the disk still matches it, this is
 * that compile's answer, as a click would give it: Download and Publish follow
 * it, the console says so. Otherwise the disk's PDF is shown as what it is,
 * the last compile's, which edits since may have outdated; nothing hands it
 * on (Download and Publish wait for a compile) and the viewer says so. A
 * compile clicked meanwhile wins: its PDF replaces this one, and a click
 * during the look runs as soon as the look ends (runCompile()).
 */
async function showLastPdf() {
  if (!state.booted || state.compiling || state.lastResult || viewer.doc) return;
  let job;
  try { job = jobName(); } catch { return; }
  if (engineKind() === "machine" && keptDigest(formatKey(job, $("compiler").value))) {
    await runCompile({ onlyIfCurrent: true });
    if (state.lastResult || viewer.doc) return;
  }
  if (state.compiling) return;
  const outputs = await guestLock.run(() =>
    texFiles.readMany(guestRun, state.emulator, [`${job}.pdf`, `${job}.synctex.gz`]));
  const pdf = outputs.get(`${job}.pdf`);
  // A compile clicked while the files were read is the answer now.
  if (!pdf || state.compiling || state.lastResult || viewer.doc) return;
  const synctexBytes = outputs.get(`${job}.synctex.gz`);
  const synctex = synctexBytes ? await parseSynctex(synctexBytes).catch(() => null) : null;
  if (state.compiling || state.lastResult || viewer.doc) return;
  state.synctexDoc = synctex;
  state.shownJob = job;
  pdfNotice(`The PDF of ${job}.tex as the machine's last compile left it; edits since then show once you compile.`);
  await showPdf(pdf);
  enable(["showInPdf"], !!state.synctexDoc);
  log(`showing ${job}.pdf from the disk, as the last compile wrote it`);
}

function pdfNotice(text) {
  const el = $("pdfnotice");
  el.textContent = text || "";
  el.hidden = !text;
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
  saveBytes(bytes, name, result.pdf ? "application/pdf" : "application/x-dvi");
  status(`Downloading ${name}.`, "ok");
});

/** Bytes the page holds, handed to the browser as a download. */
function saveBytes(bytes, name, type = "application/octet-stream") {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

/**
 * One project file, downloaded: the editor's text when it is the open file
 * with edits not yet saved, otherwise the disk's bytes, read with the guest
 * held -- a copy the page kept may be one a compile has since rewritten.
 */
async function downloadFile(path) {
  // Before the machine is up, the branch's copy.
  if (!state.booted && (state.branchSession || state.glance)) {
    const read = state.branchSession ? sessionRead(state.branchSession, path) : state.glance.read(path);
    try { saveBytes(await read, path.split("/").pop()); } catch (err) { report(err); }
    return;
  }
  if (notYet()) return;
  try {
    const name = path.split("/").pop();
    if (path === state.currentFile && state.dirty && !state.previewing) {
      saveBytes(toBytes(view.state.doc.toString()), name);
    } else {
      saveBytes(await guestLock.run(() => readProjectFile(path)), name);
    }
    status(`Downloading ${name}.`, "ok");
  } catch (err) {
    report(err);
  }
}

/**
 * The whole project as one .zip (src/tex/zip.js): what Overleaf imports, a
 * journal's upload takes, and a copy kept elsewhere is. The sources only --
 * build outputs, the main document's compiled PDF, and paths no git tree
 * holds (a .git/) are left out, as the branch's project/ leaves them -- read
 * off the disk in one guest command, after the open file's edits are saved.
 */
$("zipProject").addEventListener("click", async () => {
  if (!state.booted && !state.branchSession) return;
  $("zipProject").disabled = true;
  try {
    status("Reading the project's files…", "idle");
    const artifact = state.mainDoc ? `${jobOf(state.mainDoc)}.pdf` : null;
    const found = await guestLock.run(async () => {
      if (state.dirty) await saveNow();
      const paths = state.files.filter((path) => projectModule.isTreePath(path) &&
        !projectModule.isBuildOutput(path) && path !== artifact);
      return diskReadMany(paths);
    });
    const files = [...found].sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, bytes]) => ({ path, bytes }));
    const archive = await zip(files);
    const name = `${state.host.repo}-${currentBranch()}.zip`.replace(/[^A-Za-z0-9._-]+/g, "-");
    saveBytes(archive, name, "application/zip");
    log(`${name}: ${files.length} file${files.length === 1 ? "" : "s"}, ${(archive.length / 1048576).toFixed(2)} MB`, "ok");
    status(`Downloading ${name}.`, "ok");
  } catch (err) {
    report(err);
  } finally {
    $("zipProject").disabled = !state.booted;
  }
});

/**
 * The package resolver the compile uses, built once per boot.
 *
 * Two files bake this in beside the machine's package repository: owner.map
 * says which package ships which resource file, and repo.json says each
 * package's file name and the packages here it depends on. Both are written
 * by the image builder, which also bakes the TeX Live 2026 containers, so
 * installing a missing TL package needs no network. The page also fetches the
 * TeX Live index served beside it (spikes/tex/tlnet/, written by tlnet.mjs)
 * and merges it over the baked one: a package added to the served index after
 * the image was built is still installable, its container fetched from the
 * same static origin and staged onto the disk before tlmgr runs. A machine
 * built before the mirror has an APK index instead; those entries install
 * through apk, and their files are already on its disk. When there is no
 * index at all, a missing file is the error it always was.
 *
 * Loading it used to be most of a first compile's overhead: 4.7 s before the
 * first pass, measured in the smoke run, to copy the 4.5 MB owner map off the
 * disk through the share and then fetch and parse the served copy -- which
 * was the same bytes. Now the baked copy comes from beside the image when
 * image.json vouches for it (diskIndex), an identical served index is not
 * parsed a second time, and boot starts the load as soon as the machine is
 * up, so a compile usually finds it done.
 */
function autoInstaller() {
  // The promise, not its value: a compile that starts while boot's load is in
  // flight waits for it, where a flag set at the start would have handed that
  // compile no installer at all.
  state.imagePackages ??= loadInstaller();
  return state.imagePackages;
}

async function loadInstaller() {
  try {
    const [diskText, servedText] = await Promise.all([diskIndex(), servedIndex()]);
    const parse = (text) => {
      if (!text) return null;
      try {
        return { map: parseOwnerMap(text.owner), repo: new Map(Object.entries(JSON.parse(text.repo))) };
      } catch { return null; }
    };
    // Nothing baked beside this machine's image leaves disk null; the served
    // TeX Live index may still carry everything. A served index that is the
    // baked one adds nothing to the merge.
    const disk = parse(diskText);
    const same = !!disk && !!servedText &&
      servedText.owner === diskText.owner && servedText.repo === diskText.repo;
    const served = same ? null : parse(servedText);
    const { map, repo, staged } = mergeInstallIndex(disk, served);
    if (map.size && repo.size) {
      const { installable, unpackable } = installSets(repo);
      log(`the machine carries ${plural(installable.size, "installable package")} and ${plural(map.size, "package-file mapping")}`);
      // The image's own packages are the tab's to unpack, never news.
      const beyond = [...installable].filter((name) => !staged.has(name));
      if (beyond.length) {
        log(`the served TeX Live index adds ${beyond.length === 1 ? "a package" : "packages"} ` +
            `the machine does not carry yet: ${beyond.join(", ")}`);
      }
      // Containers known to be on the disk: learned from the guest, never
      // assumed from the index, which lists what can be installed.
      const onDisk = new Set();
      // The mirror index's digest: what this browser's copies of unpacked
      // packages are kept under (containerInPage()), so a new mirror unpacks afresh.
      const indexText = (servedText && servedText.repo) || (diskText && diskText.repo) || "";
      const indexId = indexText ? await indexDigest(indexText).catch(() => null) : null;
      return {
        map,
        indexId,
        maxRounds: 3,
        // What the machine may install, and what the tab may unpack: the
        // image's own packages only the latter (installSets()).
        installable,
        unpackable,
        // A TeX Live package that brings map files: its fonts travel with it
        // when BusyTeX takes it from the machine (packages.js fontPackageFiles()).
        fontPackage: (name) => { const entry = repo.get(name); return !!(entry && entry.tl && entry.maps); },
        // A package's index entry ({file, tl, ...}): BusyTeX unpacks a TeX
        // Live package's container itself rather than install it (machineTree()).
        entry: (name) => repo.get(name) || null,
        install: async (names) => {
          // The containers tlmgr is about to need, once the installed packages
          // are known (installFromTl's beforeInstall): what the disk already
          // has is used, the rest fetched from the app's own origin, written
          // into the 9p share and copied onto the disk, where it stays. The
          // image carries no containers since the mirror came off it (1.1 GB
          // of a disk with ~300 MB free); a machine built before that has
          // them all, and the check finds them. A machine's baked APK entries
          // are on its disk by definition and are never fetched.
          const fetchMissing = async (missing) => {
            const wanted = missing.filter((name) => !onDisk.has(name));
            const present = await alpineModule.archivesPresent(guestRun, wanted.map((name) => repo.get(name).file));
            for (const name of wanted) {
              const entry = repo.get(name);
              if (present.has(entry.file)) { onDisk.add(name); continue; }
              const bytes = await fetchArrayBuffer(asset(PROFILE.tlnetPackagesUrl) + entry.file, { mirror: true });
              await state.emulator.create_file(entry.file, new Uint8Array(bytes));
              await alpineModule.stage(guestRun, { name: entry.file, dir: alpineModule.TL_ARCHIVE });
              onDisk.add(name);
              log(`fetched ${entry.file} from the TeX Live mirror (${(bytes.byteLength / 1048576).toFixed(1)} MB)`);
            }
          };
          const tl = names.filter((name) => repo.get(name)?.tl);
          const apk = names.filter((name) => !repo.get(name)?.tl);
          const added = [];
          let output = "";
          if (tl.length) {
            const result = await alpineModule.installFromTl(guestRun, { names: tl, repo, beforeInstall: fetchMissing });
            added.push(...result.added);
            output += result.output;
          }
          if (apk.length) {
            const result = await alpineModule.installFromRepo(guestRun, { names: apk, repo });
            added.push(...result.added);
            output += result.output;
          }
          return { added, output };
        }
      };
    }
  } catch {
    // No repository to install from; compile exactly as before.
  }
  return null;
}

/**
 * The install index baked onto this machine's disk, as text: owner.map and
 * repo.json from /var/cache/packages, or null for a machine without them.
 *
 * A machine running on the served image carries the copies the builder wrote
 * beside that image, byte for byte, and image.json records their digests. A
 * fetch that matches them is the disk's index without the guest -- 4.5 MB
 * through the share is seconds of a first compile. Anything else -- an image
 * built before the digests, a copy beside the image that a half-finished
 * rebuild replaced, a page without SubtleCrypto -- reads the disk, as before.
 */
async function diskIndex() {
  const baked = state.imageMeta && state.imageMeta.index;
  if (baked) {
    try {
      const [owner, repo] = await Promise.all([
        verifiedText(asset(IMAGE.ownerMap), baked.ownerMap), verifiedText(asset(IMAGE.repo), baked.repo)
      ]);
      if (owner !== null && repo !== null) return { owner, repo };
    } catch { /* read the disk instead */ }
  }
  // No machine (a branch session): the served index alone (servedIndex()).
  if (!state.booted) return null;
  try {
    const dir = alpineModule.CACHE.replace(/^\//, "");
    const read = async (name) =>
      new TextDecoder().decode(await texFiles.readDiskFile(guestRun, state.emulator, { path: `${dir}/${name}` }));
    return { owner: await read("owner.map"), repo: await read("repo.json") };
  } catch {
    return null;
  }
}

/** A served file's text when its SHA-256 is the one given, else null. */
async function verifiedText(url, sha256) {
  if (typeof sha256 !== "string" || !sha256) return null;
  const response = await fetch(new URL(url, location.href));
  if (!response.ok) return null;
  const bytes = new Uint8Array(await response.arrayBuffer());
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hex = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
  return hex === sha256 ? new TextDecoder().decode(bytes) : null;
}

/**
 * The TeX Live index served beside the app, as text, or null where there is
 * none. Missing files are not an error: a deployment without the spike's
 * artifacts compiles exactly as it did before this existed. Text, so the
 * caller can tell an index identical to the baked one before parsing it.
 */
async function servedIndex() {
  try {
    const get = async (name) => {
      const response = await mirrorFetch(asset(PROFILE.tlnetIndexUrl) + name);
      if (!response.ok) return null;
      return await response.text();
    };
    const [ownerText, repoText] = await Promise.all([get("owner.map"), get("repo.json")]);
    if (!ownerText || !repoText) return null;
    return { owner: ownerText, repo: repoText };
  } catch {
    return null;
  }
}

/**
 * The job the chain compiles: the main document's, whichever file is open.
 * It used to be the open file when that was a root .tex, which made an
 * \input fragment at the root (abstract.tex) a failing job of its own the
 * moment it was opened; the main document is a setting instead, as on
 * Overleaf (src/tex/maindoc.js).
 *
 * The name is the user's, spaces and dots included -- a measured guest run
 * compiled "Resume v0.2.tex" with pdflatex, xelatex and bibtex, artifacts
 * under the same name -- and what checkJob still refuses is what quoting
 * cannot carry, never the character set; its refusal is now reported rather
 * than silently swapped for main.tex. A document in a subdirectory cannot be
 * the main one: its artifacts would land beside it, and the chain reads them
 * from the project root.
 */
function jobName() {
  if (!state.mainDoc) throw new Error("the project has no .tex file at its root to compile");
  return checkJob(jobOf(state.mainDoc));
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
  if (result.upToDate) {
    const row = document.createElement("div");
    row.className = "p";
    row.title = "Nothing changed since the last compile: its PDF is shown. Clean compiles from scratch.";
    row.innerHTML = `<span>up to date</span><b>${(result.totalMs / 1000).toFixed(1)} s</b><span>no pass</span>`;
    el.appendChild(row);
  }
  // How many times TeX ran and why that many (passSummary()): the status
  // bar's count and its tooltip, and this list's on the classic page. The
  // tab's and GitHub's compiles are one row each, named for where they ran
  // and counting their own TeX runs; it said "pass 1" whatever they ran.
  const summary = passSummary(result);
  el.dataset.summary = summary.label;
  el.dataset.why = summary.why;
  el.title = summary.why;
  const whole = result.backend === "busytex" ? "in the tab" : result.backend === "github" ? "on GitHub" : null;
  for (const p of result.passes) {
    const row = document.createElement("div");
    row.className = "p";
    row.innerHTML = `<span>${whole ? `${whole}, ${summary.label}` : `pass ${p.pass}`}</span><b>${(p.ms / 1000).toFixed(1)} s</b>` +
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
  for (const tool of result.tools || []) {
    const row = document.createElement("div");
    row.className = "p";
    const name = document.createElement("span");
    name.textContent = tool.browser ? `${tool.tool} (browser)` : tool.tool;
    if (tool.browser) row.title = "Run in this tab with BusyTeX's biber";
    const took = document.createElement("b");
    took.textContent = tool.ran ? `${(tool.ms / 1000).toFixed(1)} s` : "not run";
    const exit = document.createElement("span");
    exit.textContent = tool.ran ? `exit ${tool.code}` : (tool.missing ? "not installed" : "");
    row.append(name, took, exit);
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
    labels.textContent = `${plural(xref.labels, "label")}`;
    const from = document.createElement("span");
    from.textContent = `from ${xref.from}.aux`;
    row.append(file, labels, from);
    el.appendChild(row);
  }
}

// --- diagnostics --------------------------------------------------------------------

/** The last compile's messages, kept so each file can be shown its own. */
const diagnosticsState = { items: [], main: null, log: null };

/**
 * Put the open file's share of the last compile's messages in its gutter.
 * Which messages are its share is placeDiagnostics' decision: an error in an
 * included chapter is drawn in that chapter, not at the same line number of
 * whatever file happens to be open.
 */
function applyDiagnostics() {
  // The hidden editor still holds the last text file's state; a preview has
  // no gutter of its own.
  if (state.previewing) return;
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
  const placed = diagnosticsState.main
    ? placeDiagnostics(diagnosticsState.items, {
        open: state.currentFile, main: diagnosticsState.main, files: state.files
      })
    : [];
  // chktex's marks for this file, on the exact text they point at.
  const lint = (lintOn() && state.lint.get(state.currentFile)) || [];
  const doc = view.state.doc;
  const lintRanges = lint.filter((d) => d.line <= doc.lines).map((d) => {
    const line = doc.line(d.line);
    const from = Math.min(line.from + d.column - 1, line.to);
    return { from, to: Math.min(Math.max(from + d.length, from), line.to), severity: d.severity, message: d.message, source: "chktex" };
  });
  view.dispatch(setDiagnostics(view.state, [
    ...placed.map((d) => ({ ...rangeFor(d.line), severity: d.severity, message: d.hint ? `${d.message}\n\n${d.hint}` : d.message })),
    ...lintRanges
  ]));
}

/**
 * Go to where a diagnostic points: a project file opens at its line, a
 * message without a file belongs to the compiled document, and one about a
 * package lands on the compiled document without its line, which counts
 * lines of the package. The gutter places them the same way. The list here
 * and editor.html's log view (its "rrd-goto" event) both come here.
 */
async function gotoDiagnostic(item) {
  const own = projectFile(item.file, state.files);
  const target = own ?? diagnosticsState.main;
  if (target && target !== state.currentFile && state.files.includes(target)) {
    if (!await openFile(target).catch((err) => { report(err); return false; })) return;
  }
  if (own || !item.file) gotoLine(item.line);
}
document.addEventListener("rrd-goto", (event) => { gotoDiagnostic(event.detail || {}).catch(report); });

/**
 * Put a hint's \usepackage line into the compiled document's preamble
 * (preambleLine() in src/tex/hints.js says where), as an ordinary edit in
 * the editor: saved and synced like typing, and one undo takes it back. The
 * document opens at the line, so what changed is seen. Resolves to the word
 * for the button: "Added", or "Already loaded" -- the second of two errors
 * one package explains. editor.html's log view asks with "rrd-add-preamble".
 */
async function addToPreamble(line) {
  if (!(state.booted || state.branchSession)) throw new Error("the project is still opening");
  const main = [diagnosticsState.main, state.mainDoc].find((path) => path && state.files.includes(path));
  if (!main) throw new Error("the document that was compiled is no longer in the project");
  const open = () => state.currentFile === main && !state.previewing;
  if (!open()) await openFile(main);
  if (!open()) throw new Error(`${main} did not open in the editor`);
  const place = preambleLine(view.state.doc.toString(), line);
  if (!place) throw new Error(`${main} has no \\documentclass, so add ${line} where its preamble is`);
  if (!place.already && !applyEdit(view, { changes: { from: place.at, insert: place.insert }, userEvent: "input.hint" })) {
    throw new Error("the editor takes no edits while the machine starts or stops");
  }
  gotoLine(place.line);
  status(place.already ? `${main} already loads it, on line ${place.line}. Compile again.`
    : `Added ${line} to ${main}, line ${place.line}. Compile to check; Ctrl+Z takes it back.`, "ok");
  return place.already ? "Already loaded" : "Added";
}
document.addEventListener("rrd-add-preamble", (event) => {
  const { line, reply } = event.detail || {};
  if (line && typeof reply === "function") reply(addToPreamble(line));
});

/**
 * The last compile's messages, in the list under the editor (the classic
 * page shows it; editor.html hides it), in the gutter, and to editor.html's
 * log view as an "rrd-diagnostics" event: the list (listDiagnostics() in
 * src/tex/editing.js), the job, whether the compile left a PDF, and
 * whether it is a compile's own answer (`fresh`) rather than a document's
 * earlier result shown again, so the view opens by itself only for a
 * compile that failed with no PDF.
 *
 * An error whose cause is elsewhere in its file (an argument never closed,
 * which TeX reports where the file ended) is placed at the cause, from the
 * file's text: the editor's, a save's or the page's copy at once, else read
 * from the disk, and the list drawn again unless a later compile has
 * replaced it meanwhile.
 */
function showDiagnostics(logResult, job, { pdf = true, fresh = false, sources = null } = {}) {
  const main = `${job}.tex`;
  const known = sources || new Map();
  const unread = [];
  if (!sources) {
    for (const path of diagnosticSources(logResult, main)) {
      if (!state.files.includes(path)) continue;
      if (path === state.currentFile && !state.previewing) {
        known.set(path, view.state.doc.toString());
        continue;
      }
      const bytes = pendingSaves.get(path) ?? copies.get(path);
      if (bytes) known.set(path, new TextDecoder().decode(bytes));
      else unread.push(path);
    }
  }
  const shown = listDiagnostics(logResult, { main, sources: known });
  diagnosticsState.log = logResult;
  if (unread.length) {
    guestLock.run(() => diskReadMany(unread)).then((read) => {
      if (diagnosticsState.log !== logResult) return;
      const decoder = new TextDecoder();
      for (const [path, bytes] of read) known.set(path, decoder.decode(bytes));
      showDiagnostics(logResult, job, { pdf, fresh: false, sources: known });
    }, () => { /* the list stays as TeX placed it */ });
  }
  diagnosticsState.items = shown;
  diagnosticsState.main = `${job}.tex`;
  applyDiagnostics();
  document.dispatchEvent(new CustomEvent("rrd-diagnostics", {
    detail: { items: shown.map((item) => ({ ...item })), job, pdf: !!pdf, fresh: !!fresh }
  }));

  const el = $("diagnostics");
  el.innerHTML = "";
  if (!shown.length) {
    const empty = document.createElement("div");
    empty.className = "d";
    empty.textContent = "No problems reported.";
    el.appendChild(empty);
    return;
  }
  for (const item of shown) {
    const row = document.createElement("div");
    row.className = `d ${item.severity}`;
    const where = document.createElement("span");
    where.className = "where";
    // The log's file stack names the innermost file being read, which may be a
    // class or a package. The list outlives a file switch, so it names the
    // file whenever the log did.
    where.textContent = (item.line ? `line ${item.line}` : "-") +
                        (item.file ? ` · ${item.file}` : "");
    const message = document.createElement("span");
    message.textContent = item.count > 1 ? `${item.message} ×${item.count}` : item.message;
    // What the error means, and the line that fixes it (src/tex/hints.js).
    if (item.hint) {
      const hint = document.createElement("span");
      hint.className = "hint";
      hint.textContent = item.hint;
      if (item.add) {
        const code = document.createElement("code");
        code.textContent = item.add;
        const add = document.createElement("button");
        add.type = "button";
        add.textContent = "Add to preamble";
        add.title = "Put this line into the main document's preamble";
        add.addEventListener("click", (event) => {
          // The row's own click opens the file at the error; this one adds the line.
          event.stopPropagation();
          add.disabled = true;
          addToPreamble(item.add).then((said) => { add.textContent = said; },
            (err) => { add.disabled = false; status(`Not added: ${err.message}.`, "bad"); });
        });
        hint.append(" ", code, " ", add);
      }
      message.append(hint);
    }
    row.append(where, message);
    row.addEventListener("click", () => { gotoDiagnostic(item).catch(report); });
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

/**
 * The viewer: every page of the document in one scrolling column, the way
 * Overleaf shows a PDF. Pages are laid out at once (sizes are cheap: one
 * viewport per page) and drawn only near the viewport, at the device's pixel
 * density, each into a fresh canvas swapped in when it is done -- so a zoom
 * shows the old drawing stretched until the sharp one lands, and a render
 * superseded by another is cancelled rather than fought over. The arithmetic
 * (layout, zoom steps, where the reader is, search) is src/tex/viewer.js.
 */
const viewer = {
  doc: null, pdfPages: [], sizes: [], geometry: null, gen: 0,
  scale: 1, fit: true, pages: [], frame: 0,
  text: null, query: "", matches: [], matchIndex: -1,
  mark: null
};
try {
  const saved = localStorage.getItem("tex.pdfZoom");
  if (saved && saved !== "fit" && Number(saved) > 0) { viewer.fit = false; viewer.scale = clampZoom(Number(saved)); }
} catch { /* storage may be unavailable */ }

const pdfWrap = $("pdfwrap");

/**
 * Free a pdf.js document. In the vendored 6.x a document has no destroy();
 * its loading task does. The old viewer called the missing method inside a
 * try that swallowed the TypeError, so every recompile kept the previous
 * document -- and its worker-side copy -- alive.
 */
function destroyPdf(doc) {
  try { doc.loadingTask.destroy().catch(() => {}); } catch { /* already gone */ }
}
const VIEWER_CONTROLS = ["prevPage", "pageInput", "nextPage", "zoomOut", "zoomIn", "zoomFit", "pdfSearch", "searchPrev", "searchNext"];

/**
 * Show a compiled PDF, or nothing. A new document goes where the reader was
 * in the old one -- same page, same fraction down it -- not to page 1.
 */
async function showPdf(bytes) {
  const anchor = viewer.geometry ? anchorAt(pdfWrap.scrollTop, viewer.geometry) : { page: 0, fraction: 0 };
  const gen = ++viewer.gen;
  const old = viewer.doc;
  if (!bytes) {
    clearViewer();
    if (old) destroyPdf(old);
    return;
  }
  // pdf.js takes ownership of the buffer it is given, so hand it a copy: the
  // bytes also belong to the compile result, which the publish button reuses.
  const doc = await pdfjs.getDocument({ data: bytes.slice(), ...PDF_OPTIONS }).promise;
  // Every page's size is needed before the first is placed, and pdf.js answers
  // getPage() from its worker: asked one at a time, a long document waited a
  // worker round trip a page before the viewer appeared. Asked together, the
  // worker answers them as a batch.
  if (gen !== viewer.gen) { destroyPdf(doc); return; }
  let pdfPages;
  try {
    pdfPages = await Promise.all(Array.from({ length: doc.numPages }, (_, i) => doc.getPage(i + 1)));
  } catch (err) {
    destroyPdf(doc);
    throw err;
  }
  const sizes = pdfPages.map((page) => {
    const vp = page.getViewport({ scale: 1 });
    return { width: vp.width, height: vp.height };
  });
  if (gen !== viewer.gen) { destroyPdf(doc); return; }

  for (const p of viewer.pages) if (p.task) p.task.cancel();
  Object.assign(viewer, { doc, pdfPages, sizes, text: null, matches: [], matchIndex: -1, mark: null });
  buildPages();
  if (viewer.fit) viewer.scale = fitWidth(sizes.map((s) => s.width), pdfWrap.clientWidth);
  placePages();
  pdfWrap.scrollTop = scrollFor(anchor, viewer.geometry);
  enable(VIEWER_CONTROLS, true);
  if (old) destroyPdf(old);
  // A search that was open follows the document it is searching.
  if (viewer.query) await runSearch(viewer.query, { keepIndex: true });
  scheduleDraw();
}

function clearViewer() {
  for (const p of viewer.pages) if (p.task) p.task.cancel();
  Object.assign(viewer, { doc: null, pdfPages: [], sizes: [], geometry: null, pages: [],
                          text: null, matches: [], matchIndex: -1, mark: null });
  $("pdfpages").innerHTML = "";
  $("pdfpages").style.height = "0px";
  $("pageLabel").textContent = "";
  $("pageInput").value = "";
  $("zoomLabel").textContent = "";
  $("searchCount").textContent = "";
  enable(VIEWER_CONTROLS, false);
}

/** One element per page, each with an empty canvas and a click into the source. */
function buildPages() {
  const column = $("pdfpages");
  column.innerHTML = "";
  viewer.pages = viewer.sizes.map((_, index) => {
    const el = document.createElement("div");
    el.className = "pdfpage";
    el.dataset.page = String(index + 1);
    const canvas = document.createElement("canvas");
    canvas.width = 0;
    canvas.height = 0;
    el.appendChild(canvas);
    el.addEventListener("click", (event) => pageClicked(index, event).catch(report));
    column.appendChild(el);
    return { el, canvas, drawn: 0, task: null };
  });
}

/** Size and place every page for the current scale. Drawings go stale, not blank. */
function placePages() {
  const geometry = layout(viewer.sizes, viewer.scale);
  viewer.geometry = geometry;
  const width = Math.max(0, ...geometry.widths) + 2 * COLUMN_PADDING;
  const column = $("pdfpages");
  column.style.width = `${width}px`;
  column.style.height = `${geometry.total}px`;
  viewer.pages.forEach((p, i) => {
    p.el.style.top = `${geometry.tops[i]}px`;
    p.el.style.left = `${(width - geometry.widths[i]) / 2}px`;
    p.el.style.width = `${geometry.widths[i]}px`;
    p.el.style.height = `${geometry.heights[i]}px`;
  });
  $("zoomLabel").textContent = `${Math.round(viewer.scale * 100)}%`;
  $("zoomFit").classList.toggle("primary", viewer.fit);
  drawHits();
}

/** Change the scale, keeping the reader on the same part of the same page. */
function setScale(scale, { fit = false } = {}) {
  if (!viewer.doc) return;
  const anchor = anchorAt(pdfWrap.scrollTop, viewer.geometry);
  viewer.fit = fit;
  viewer.scale = clampZoom(scale);
  try { localStorage.setItem("tex.pdfZoom", fit ? "fit" : String(viewer.scale)); } catch { /* ignore */ }
  placePages();
  pdfWrap.scrollTop = scrollFor(anchor, viewer.geometry);
  if (viewer.mark) placeMark();
  scheduleDraw();
}

/** Draw what is near the viewport, release what is far: at most once a frame. */
function scheduleDraw() {
  if (viewer.frame) return;
  viewer.frame = requestAnimationFrame(() => {
    viewer.frame = 0;
    if (!viewer.geometry) return;
    const near = new Set(pagesNear(pdfWrap.scrollTop, pdfWrap.clientHeight, viewer.geometry, 1));
    viewer.pages.forEach((p, i) => {
      if (near.has(i)) {
        if (p.drawn !== viewer.scale) drawPage(i).catch(report);
      } else if (p.drawn || p.task) {
        // A canvas at device density is megabytes; a hundred of them is a
        // tab the browser kills. Far pages give theirs back.
        if (p.task) { p.task.cancel(); p.task = null; }
        p.canvas.width = 0;
        p.canvas.height = 0;
        p.drawn = 0;
      }
    });
    const current = currentPage(pdfWrap.scrollTop, pdfWrap.clientHeight, viewer.geometry);
    $("pageLabel").textContent = `/ ${viewer.pages.length}`;
    // Not under a reader typing a page number into it.
    if (document.activeElement !== $("pageInput")) $("pageInput").value = String(current + 1);
  });
}

async function drawPage(index) {
  const p = viewer.pages[index];
  const gen = viewer.gen;
  const scale = viewer.scale;
  if (p.task) p.task.cancel();
  p.drawn = scale;
  const ratio = window.devicePixelRatio || 1;
  const viewport = viewer.pdfPages[index].getViewport({ scale: scale * ratio });
  const canvas = document.createElement("canvas");
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  const task = viewer.pdfPages[index].render({ canvasContext: canvas.getContext("2d"), viewport });
  p.task = task;
  try {
    await task.promise;
  } catch (err) {
    if (err instanceof pdfjs.RenderingCancelledException || (err && err.name === "RenderingCancelledException")) {
      if (p.task === task) { p.task = null; p.drawn = 0; }
      return;
    }
    throw err;
  }
  // Superseded while drawing: a newer document, a newer render of this page.
  if (gen !== viewer.gen || p.task !== task) return;
  p.task = null;
  p.el.replaceChild(canvas, p.canvas);
  p.canvas = canvas;
  // A page without its links is still the page; said where a developer looks.
  addLinks(index).catch((err) => console.warn(`the PDF's links on page ${index + 1} were not placed:`, err));
}

/** An address a link in the PDF may open: the web's and mail's, nothing a page could run. */
function safeLink(url) {
  try {
    const parsed = new URL(url);
    return ["http:", "https:", "mailto:"].includes(parsed.protocol) ? parsed.href : null;
  } catch { return null; }
}

/**
 * A page's links -- hyperref's \href, \ref and \cite, the table of
 * contents -- over its drawing. pdf.js draws a page onto a canvas, which
 * has none, so no link in a PDF could be followed. Each link annotation gets
 * an anchor over its rectangle, placed in percentages of the page so a zoom
 * carries it. One into the document scrolls there; one out of it opens in a
 * new tab, the web's and mail's only, since the PDF is made from what anyone
 * the repository is shared with wrote. A link's click is not the page's
 * click into the source (pageClicked()).
 */
async function addLinks(index) {
  const p = viewer.pages[index];
  if (!p || p.links) return;
  p.links = true;
  const doc = viewer.doc;
  const page = viewer.pdfPages[index];
  const annotations = await page.getAnnotations({ intent: "display" });
  if (doc !== viewer.doc || viewer.pages[index] !== p) return;
  const vp = page.getViewport({ scale: 1 });
  const pct = (n, of) => `${(n / of) * 100}%`;
  for (const a of annotations) {
    if (a.subtype !== "Link" || !Array.isArray(a.rect)) continue;
    const external = a.url ? safeLink(a.url) : null;
    if (!external && a.dest == null) continue;
    // Corner by corner: pdf.js 6 has no convertToViewportRectangle.
    const [x1, y1] = vp.convertToViewportPoint(a.rect[0], a.rect[1]);
    const [x2, y2] = vp.convertToViewportPoint(a.rect[2], a.rect[3]);
    const link = document.createElement("a");
    link.className = "pdflink";
    link.style.cssText = "position:absolute;z-index:2;display:block;" +
      `left:${pct(Math.min(x1, x2), vp.width)};top:${pct(Math.min(y1, y2), vp.height)};` +
      `width:${pct(Math.abs(x2 - x1), vp.width)};height:${pct(Math.abs(y2 - y1), vp.height)}`;
    if (external) {
      link.href = external;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.title = external;
    } else {
      link.href = "#";
      link.dataset.internal = "";
      link.addEventListener("click", (event) => {
        event.preventDefault();
        goToDest(doc, a.dest).catch(report);
      });
    }
    link.addEventListener("click", (event) => event.stopPropagation());
    p.el.append(link);
  }
}

/** Scroll to a destination in the document: a name or an explicit array. */
async function goToDest(doc, dest) {
  const explicit = typeof dest === "string" ? await doc.getDestination(dest) : dest;
  if (doc !== viewer.doc || !Array.isArray(explicit) || !explicit.length || !viewer.geometry) return;
  const target = explicit[0];
  const index = target && typeof target === "object" ? await doc.getPageIndex(target) : Number(target);
  if (doc !== viewer.doc || !Number.isInteger(index) || index < 0 || index >= viewer.pages.length) return;
  // XYZ names a height on the page (left, top, zoom), FitH and FitBH a top;
  // the other kinds show the page from its top.
  const kind = explicit[1] && explicit[1].name;
  const top = kind === "XYZ" ? explicit[3] : (kind === "FitH" || kind === "FitBH") ? explicit[2] : null;
  let y = 0;
  if (typeof top === "number") {
    const vp = viewer.pdfPages[index].getViewport({ scale: viewer.scale });
    y = Math.max(0, vp.convertToViewportPoint(0, top)[1]);
  }
  pdfWrap.scrollTop = viewer.geometry.tops[index] + y - COLUMN_PADDING;
}

pdfWrap.addEventListener("scroll", scheduleDraw, { passive: true });

// Fit-width follows the pane: a dragged split or a resized window refits.
// In the next frame, once per frame, not inside the callback: refitting
// resizes the pages inside the pane it observes, and doing that in the
// callback is a resize the browser must deliver in the same frame -- a
// panel drag reported "ResizeObserver loop completed with undelivered
// notifications" in the status bar as a script error. The pane reserves its
// scrollbar's gutter (tex.html), so a refit that makes the scrollbar come or
// go no longer changes the width it was fitted to.
let refitFrame = 0;
new ResizeObserver(() => {
  if (refitFrame) return;
  refitFrame = requestAnimationFrame(() => {
    refitFrame = 0;
    if (viewer.doc && viewer.fit) {
      const scale = fitWidth(viewer.sizes.map((s) => s.width), pdfWrap.clientWidth);
      if (Math.abs(scale - viewer.scale) > 0.005) setScale(scale, { fit: true });
    }
    scheduleDraw();
  });
}).observe(pdfWrap);

$("zoomIn").addEventListener("click", () => setScale(stepZoom(viewer.scale, 1)));
$("zoomOut").addEventListener("click", () => setScale(stepZoom(viewer.scale, -1)));
$("zoomFit").addEventListener("click", () =>
  setScale(fitWidth(viewer.sizes.map((s) => s.width), pdfWrap.clientWidth), { fit: true }));
pdfWrap.addEventListener("wheel", (event) => {
  if (!event.ctrlKey || !viewer.doc) return;
  event.preventDefault();
  setScale(stepZoom(viewer.scale, event.deltaY < 0 ? 1 : -1));
}, { passive: false });

function scrollToPage(index) {
  if (!viewer.geometry) return;
  const i = Math.min(Math.max(index, 0), viewer.pages.length - 1);
  pdfWrap.scrollTop = viewer.geometry.tops[i] - COLUMN_PADDING;
}
$("prevPage").addEventListener("click", () => {
  if (viewer.geometry) scrollToPage(currentPage(pdfWrap.scrollTop, pdfWrap.clientHeight, viewer.geometry) - 1);
});
$("nextPage").addEventListener("click", () => {
  if (viewer.geometry) scrollToPage(currentPage(pdfWrap.scrollTop, pdfWrap.clientHeight, viewer.geometry) + 1);
});
// A page by number: Enter goes there, Escape gives the box back to the page in view.
$("pageInput").addEventListener("focus", () => $("pageInput").select());
$("pageInput").addEventListener("keydown", (event) => {
  if (event.key === "Escape") { $("pageInput").blur(); return; }
  if (event.key !== "Enter") return;
  event.preventDefault();
  const page = Number.parseInt($("pageInput").value, 10);
  if (Number.isInteger(page) && viewer.geometry) scrollToPage(page - 1);
  $("pageInput").blur();
});
$("pageInput").addEventListener("blur", scheduleDraw);

// --- searching the PDF ----------------------------------------------------------------

/**
 * Find a phrase in the PDF's text. The text is read once per document, page
 * by page, the first time it is searched; matches are drawn on every page
 * and the current one is brought into view.
 */
async function runSearch(query, { keepIndex = false } = {}) {
  viewer.query = query;
  if (!viewer.doc) return;
  if (!viewer.text) {
    const gen = viewer.gen;
    const text = [];
    for (const page of viewer.pdfPages) text.push((await page.getTextContent()).items);
    if (gen !== viewer.gen) return;
    viewer.text = text;
  }
  const previous = viewer.matchIndex;
  viewer.matches = searchPages(viewer.text, query);
  if (!viewer.matches.length) viewer.matchIndex = -1;
  else if (keepIndex && previous >= 0) viewer.matchIndex = Math.min(previous, viewer.matches.length - 1);
  else {
    // The first match at or after the page being read, as a find bar does.
    const here = currentPage(pdfWrap.scrollTop, pdfWrap.clientHeight, viewer.geometry);
    const next = viewer.matches.findIndex((m) => m.page >= here);
    viewer.matchIndex = next >= 0 ? next : 0;
  }
  drawHits();
  if (!keepIndex) revealMatch();
}

function stepMatch(direction) {
  if (!viewer.matches.length) return;
  viewer.matchIndex = (viewer.matchIndex + direction + viewer.matches.length) % viewer.matches.length;
  drawHits();
  revealMatch();
}

/** The boxes a match covers on its page, in the page's CSS pixels. */
function hitBoxes(match) {
  const items = viewer.text[match.page];
  const viewport = viewer.pdfPages[match.page].getViewport({ scale: viewer.scale });
  return match.spans.map((span) => {
    const item = items[span.item];
    const tx = pdfjs.Util.transform(viewport.transform, item.transform);
    const height = Math.hypot(tx[2], tx[3]);
    const width = item.width * viewer.scale;
    const per = item.str.length ? width / item.str.length : 0;
    return { left: tx[4] + per * span.from, top: tx[5] - height, width: per * (span.to - span.from), height };
  });
}

/** A common word matches thousands of times; that many boxes is a stall. */
const MAX_DRAWN_HITS = 500;

function drawHits() {
  for (const el of document.querySelectorAll("#pdfpages .pdfhit")) el.remove();
  const count = viewer.matches.length;
  $("searchCount").textContent = viewer.query
    ? (count ? `${viewer.matchIndex + 1} / ${count}` : "no matches")
    : "";
  if (!count || !viewer.text) return;
  viewer.matches.forEach((match, index) => {
    if (index >= MAX_DRAWN_HITS && index !== viewer.matchIndex) return;
    for (const box of hitBoxes(match)) {
      const el = document.createElement("div");
      el.className = "pdfhit" + (index === viewer.matchIndex ? " current" : "");
      Object.assign(el.style, {
        left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px`
      });
      viewer.pages[match.page].el.appendChild(el);
    }
  });
}

function revealMatch() {
  const match = viewer.matches[viewer.matchIndex];
  if (!match) return;
  const [box] = hitBoxes(match);
  const top = viewer.geometry.tops[match.page] + (box ? box.top : 0);
  pdfWrap.scrollTop = Math.max(0, top - pdfWrap.clientHeight / 3);
}

function searchFromBox(direction) {
  const query = $("pdfSearch").value;
  if (query !== viewer.query || !viewer.matches.length) runSearch(query).catch(report);
  else stepMatch(direction);
}
$("pdfSearch").addEventListener("keydown", (event) => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  searchFromBox(event.shiftKey ? -1 : 1);
});
// Searched as it is typed, once typing pauses (SEARCH_TYPING_MS), as a
// browser's find bar does; it waited for Enter. From two characters: one
// letter matches most of a page, which is a scroll to nowhere and a page
// of boxes. Enter and the arrows still step through the matches.
const SEARCH_TYPING_MS = 250;
const SEARCH_MIN_CHARS = 2;
let searchTimer = null;
$("pdfSearch").addEventListener("input", () => {
  clearTimeout(searchTimer);
  const query = $("pdfSearch").value;
  if (query.trim().length < SEARCH_MIN_CHARS) {
    // Cleared, or too short to search: the highlights go.
    if (viewer.query) { viewer.query = ""; viewer.matches = []; viewer.matchIndex = -1; drawHits(); }
    return;
  }
  searchTimer = setTimeout(() => {
    if ($("pdfSearch").value === query && query !== viewer.query) runSearch(query).catch(report);
  }, SEARCH_TYPING_MS);
});
$("searchNext").addEventListener("click", () => searchFromBox(1));
$("searchPrev").addEventListener("click", () => searchFromBox(-1));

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
 * Click in the PDF, land in the source. The click is in the page element's
 * CSS pixels, which is exactly what a viewport at the current scale maps:
 * it turns them into PDF points, y is flipped (viewers count it up from the
 * bottom, synctex down from the top), the units are bridged (PDF big points
 * to TeX points to synctex sp), and the nearest mark on that page names the
 * line. The mark also names the file it came from, so text typeset from an
 * \input chapter opens that chapter before the line is highlighted --
 * otherwise the jump would highlight the same line number of whatever file
 * happened to be open.
 */
async function pageClicked(index, event) {
  if (!state.synctexDoc || !viewer.doc) return;
  const rect = viewer.pages[index].el.getBoundingClientRect();
  const viewport = viewer.pdfPages[index].getViewport({ scale: viewer.scale });
  const [pdfX, pdfY] = viewport.convertToPdfPoint(event.clientX - rect.left, event.clientY - rect.top);
  // The viewport's own origin in PDF space is the page's top corner, so the
  // flip is one subtraction whatever the page's size is.
  const [, topY] = viewport.convertToPdfPoint(0, 0);
  const synctexX = pdfX * TEX_PT_PER_BP * SP_PER_POINT;
  const synctexY = (topY - pdfY) * TEX_PT_PER_BP * SP_PER_POINT;
  const mark = fromPdfPoint(state.synctexDoc, index + 1, synctexX, synctexY);
  if (!mark) return;

  const inputPath = mark.tag != null ? state.synctexDoc.files[String(mark.tag)] : null;
  const file = inputPath ? projectFileFor(inputPath) : null;
  if (file && file !== state.currentFile) {
    try { await openFile(file); } catch (err) { report(err); return; }
  }
  gotoLine(mark.line);
}

/**
 * Draw the synctex mark where viewer.mark says, at the current scale, and
 * return its y within the page (null when the page is gone).
 */
function placeMark() {
  const { page, x, y } = viewer.mark;
  if (!viewer.pages[page]) return null;
  let el = document.querySelector("#pdfpages .synctex-mark");
  if (!el) { el = document.createElement("div"); el.className = "synctex-mark"; }
  const viewport = viewer.pdfPages[page].getViewport({ scale: viewer.scale });
  // Synctex y is from the page's top, PDF y from the bottom: flip it back
  // before the viewport maps the point to the page's CSS pixels.
  const [, topY] = viewport.convertToPdfPoint(0, 0);
  const [vx, vy] = viewport.convertToViewportPoint(x / TEX_PT_PER_BP, topY - y / TEX_PT_PER_BP);
  const width = 60 * viewer.scale;
  const height = 16 * viewer.scale;
  Object.assign(el.style, {
    left: `${vx - width / 2}px`, top: `${vy - height * 0.75}px`, width: `${width}px`, height: `${height}px`
  });
  viewer.pages[page].el.appendChild(el);
  return vy;
}

/** The other direction: this line's place in the PDF, highlighted and scrolled to. */
$("showInPdf").addEventListener("click", () => {
  if (!state.synctexDoc || !viewer.doc || state.previewing) return;
  const line = view.state.doc.lineAt(view.state.selection.main.from).number;
  // Pinned to the open file: line numbers are per-file, and the nearest
  // anchor above is only this line's neighbor within its own document.
  const point = toPdfPoint(state.synctexDoc, line, tagForFile(state.synctexDoc, state.currentFile));
  if (!point) { status("Synctex has nothing for that line.", "warn"); return; }
  const tex = toPoints(point);
  viewer.mark = { page: point.page - 1, x: tex.x, y: tex.y };
  const vy = placeMark();
  if (vy === null) return;
  pdfWrap.scrollTop = Math.max(0, viewer.geometry.tops[point.page - 1] + vy - pdfWrap.clientHeight / 2);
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
 * and it must never break the machine sync that ran before it. So it is
 * returned, not thrown: false when a push was tried and did not land, which
 * the caller hands to the planner (planner.projectFailed()). True otherwise,
 * including the cases where the lane is off -- retrying those changes nothing.
 *
 * It is two halves, so a sync can let the guest go between them
 * (syncHeld()): readProjectChanges() reads the files from the guest, and
 * pushProject() commits them, which is all network.
 *
 * @returns {Promise<boolean>}
 */
async function commitProject({ message } = {}) {
  return pushProject(await readProjectChanges(), { message });
}

/**
 * What the project lane owes, read off the disk: the frozen dirty set and
 * the bytes of every path in it. Null when the lane is off or owes nothing.
 * Called with the guest held.
 */
async function readProjectChanges() {
  if (!state.project || !state.host || !state.machine) return null;
  // No lease means another tab owns the branch; this one runs the machine
  // but does not write it, and that includes the project lane.
  if (!state.syncable) return null;
  // A boot whose pull failed does not know the branch's project files, and
  // an empty index would make this commit the workspace as the whole
  // project. The machine lane still carries the edits; the next boot's pull
  // finds them newer on the disk and owes them here.
  if (!state.project.known) return null;

  const index = state.project.index;
  const dirty = state.project.dirty;
  // Frozen before the reads: a path saved again while this push is out stays
  // owed afterwards, which clearing the whole set on success used to forget.
  const carried = dirty.snapshot();
  // Edits a queued save could not land (PendingSaves) are owed like any other
  // dirty path, even if the user never opens the file again. They are newer
  // than both the disk and the page's read copy, so they win when read below.
  const pending = pendingSaves.snapshot();
  const adopting = index.size === 0;
  const paths = new Set(carried.keys());
  for (const path of pending.keys()) paths.add(path);
  if (adopting) {
    for (const path of state.files) paths.add(path);
  }
  if (!paths.size) return null;

  const writes = [];
  const removes = [];
  // A path no git tree can hold (a cloned repository's .git/) stays on the
  // disk and off project/: GitHub refused the whole commit for it, on every
  // retry (project.js isTreePath()).
  noteOffBranch([...paths].filter((path) => !projectModule.isTreePath(path)));
  // A document's compiled PDF is an artifact, not a source: publishing is
  // the lane that carries it. Only that one, as the scan decides
  // (isCompiledPdf()): adoption used to leave out every PDF, so a
  // template's logos, corner art and datasheets never reached the branch,
  // and GitHub's runner, which compiles the branch, set none of them.
  const sent = [...paths].filter((path) => projectModule.isTreePath(path) &&
    !projectModule.isBuildOutput(path) &&
    !(adopting && isCompiledPdf(path, state.files)));
  // Every path in one command (files.js readMany()): two round trips a file,
  // read one by one, made the adoption of a whole workspace seconds of boot.
  // A path the archive lacks is asked about once more on its own before it
  // counts as a removal: the archive leaves out whatever tar could not read,
  // for any reason, and a removal deletes the file from the branch -- only
  // maybeRead() tells a missing file from a failed read (it throws on one).
  const found = await texFiles.readMany(guestRun, state.emulator, sent);
  for (const [path, bytes] of found) copies.put(path, bytes);
  for (const path of sent) {
    // A queued save that failed is the newest copy of the path; the archive
    // may hold the older disk bytes or nothing at all.
    const held = pending.get(path);
    const bytes = held ?? found.get(path) ?? await texFiles.maybeRead(guestRun, state.emulator, { path });
    if (bytes === null) removes.push(path);
    else writes.push({ path, bytes });
  }
  return { index, carried, writes, removes };
}

/**
 * Say once a session which folders the project lane leaves off the branch
 * because no git tree can hold their paths: each one's leading part up to
 * the component that cannot be in a tree ("sub/.git/"), with a file count.
 */
const offBranchNoted = new Set();
function noteOffBranch(paths) {
  const groups = new Map();
  for (const path of paths) {
    const parts = path.split("/");
    const bad = parts.findIndex((part) => !projectModule.isTreePath(part || "."));
    const head = parts.slice(0, bad + 1).join("/") + (bad < parts.length - 1 ? "/" : "");
    groups.set(head, (groups.get(head) || 0) + 1);
  }
  const fresh = [...groups].filter(([head]) => !offBranchNoted.has(head));
  if (!fresh.length) return;
  for (const [head] of fresh) offBranchNoted.add(head);
  log(`project: ${fresh.map(([head, n]) => `${head} (${n} file${n === 1 ? "" : "s"})`).join(", ")} ` +
      "stays on the machine's disk and off project/ on the branch: a git tree cannot hold a .git, " +
      "\".\" or \"..\" path component, and GitHub refuses the whole commit for one", "warn");
}

/**
 * Commit what readProjectChanges() read; needs no guest. A path saved again
 * while the push is out stays owed (the dirty set was frozen at the read).
 */
async function pushProject(prepared, { message, force = [] } = {}) {
  if (!prepared) return true;
  const { index, carried, writes, removes } = prepared;
  const dirty = state.project.dirty;
  try {
    const note = state.project.note;
    // Checked: a file changed elsewhere since this session read it is held
    // back and asked about (noteConflicts()), never overwritten.
    const result = await projectModule.commit(state.host, {
      branch: currentBranch(), writes, removes, index,
      message: message || (note ? `project: ${note}` : undefined),
      check: true, force, requireBranch: branchMode(),
      // A file another writer changed too is merged line by line when the
      // two changed different lines (src/tex/merge.js); only the rest are asked about.
      merge: projectModule.textMerger(state.host)
    });
    if (note === state.project.note) state.project.note = null;
    state.project.index = result.index;
    state.project.known = true;
    const held = new Set((result.conflicts || []).map((conflict) => conflict.path));
    dirty.settle(new Map([...carried].filter(([path]) => !held.has(path))));
    noteConflicts(result.conflicts || [], [...carried.keys()]);
    for (const merged of result.merged || []) {
      await takeMerged(merged, writes.find((write) => write.path === merged.path), index.get(merged.path));
    }
    // What the commit carried is on the branch; the browser's copy of it is
    // no longer the only one.
    if (journal && state.journalScope) journal.settle(state.journalScope, result.index).catch(() => {});
    // Pending bytes the push carried stay pending: they are on the branch now,
    // not on the disk, and only a write that lands drops them (saveNow(),
    // writePendingSaves()). Dropped here, the editor reopened the disk's
    // older text and the next boot pushed it back over the branch's.
    if (result.commit) {
      log(`project: ${result.files} file${result.files === 1 ? "" : "s"} ` +
          `-> ${result.commit.slice(0, 8)}`, "ok");
      // Made on the head this tab last took: the branch moved by this commit
      // alone, so the next check has nothing to read. On any other head,
      // another writer's commit came between, and the check reads it.
      // Not while files the last check left waiting may still differ: the
      // next check reads the branch, as it did before.
      if (result.parent && result.parent === state.project.seenHead && !state.project.waiting) seenAt(result.commit, undefined);
    }
    return true;
  } catch (err) {
    log("project: push failed: " + err.message + "; it is tried again after the next idle stretch", "warn");
    return false;
  }
}

/**
 * Write the disk's record of the project files it matches -- the branch's
 * project/ as this session last knew it -- just before a machine sync
 * captures the disk, so the machine commit carries a record that describes
 * it (src/tex/project.js BASE_PATH, recordBase()). The next boot reads it
 * to tell an edit made on this disk from one made on the branch. No write
 * when it already says the same, and none from an index a failed pull left
 * empty. A failure costs the next boot precision, not the sync.
 */
async function recordProjectBase() {
  if (!state.project || !state.project.known) return;
  try {
    // A path whose newest bytes are still only in the page (a save that did
    // not land) is recorded as the disk holds it, not as the index names it
    // (project.js diskIndex()). maybeRead() for one the archive lacks: its
    // absence alone does not prove the file is gone.
    let index = state.project.index;
    if (pendingSaves.size) {
      const paths = [...pendingSaves.snapshot().keys()];
      const found = await texFiles.readMany(guestRun, state.emulator, paths);
      const onDisk = new Map();
      for (const path of paths) {
        onDisk.set(path, found.get(path) ?? await texFiles.maybeRead(guestRun, state.emulator, { path }));
      }
      index = await projectModule.diskIndex(index, onDisk);
    }
    state.project.recorded = await projectModule.recordBase(guestRun, state.emulator, index, {
      previous: state.project.recorded
    });
  } catch (err) {
    log(`project: the disk's record of its project files was not updated (${err.message}); ` +
        "the next boot may name conflicts that are not", "warn");
  }
}

// --- working with others on one branch ---------------------------------------
//
// A save merges another writer's changes to the same file when the two
// changed different lines (pushProject(), project.js commit()'s `merge`),
// and the branch is read every WATCH_MS while the tab is shown, so others'
// changes arrive without a reload: a file this tab has not touched since it
// last matched the branch takes the branch's copy (the open one in place,
// the reader's cursor kept), and one it has touched waits for its next save,
// which merges. The head's author is published ("rrd-activity") for the
// status bar's "who edited last".

/** An editor change that is another writer's, not the reader's. */
const remoteChange = Annotation.define();
const WATCH_MS = 30000;

/** Put a file's new text into the open editor, where the reader is looking. */
function showIncoming(path, text) {
  if (state.currentFile !== path || state.previewing) return;
  const now = view.state.doc.toString();
  if (now === text) return;
  view.dispatch({ changes: replacement(now, text), annotations: [remoteChange.of(true), Transaction.addToHistory.of(false)] });
}

/**
 * A save the commit merged with another writer's changes: this tab's copy
 * takes the merge. If the reader typed since the save was read, their new
 * text is merged with it too; failing that, the file stays as typed and
 * owed, and its index goes back to the version before, so the next save
 * meets the other writer's lines as a conflict rather than reverting them.
 */
async function takeMerged({ path, bytes }, sent, before) {
  const decoder = new TextDecoder();
  const mergedText = decoder.decode(bytes);
  const typing = state.currentFile === path && !state.previewing;
  const sentText = sent ? decoder.decode(sent.bytes) : null;
  const nowText = typing ? view.state.doc.toString() : sentText;
  let text = mergedText;
  if (nowText !== null && sentText !== null && nowText !== sentText) {
    const again = merge3(sentText, nowText, mergedText);
    if (!again.clean) {
      if (before !== undefined) state.project.index.set(path, before);
      state.project.dirty.mark(path);
      log(`project: ${path} changed here while it was being merged with another writer's edit; ` +
          "it is checked again on the next save", "warn");
      return;
    }
    text = again.text;
  }
  const out = text === mergedText ? bytes : new TextEncoder().encode(text);
  await writeLocal(path, out);
  if (typing) showIncoming(path, text);
  if (text !== mergedText) state.project.dirty.mark(path);
  journalDrop(path);
  log(`project: merged ${path} with another writer's edit to other lines of it`, "ok");
}

/** Who moved the branch last, for the status bar: anyone but this account. */
function noteActivity(ref) {
  if (!ref || !ref.author) return;
  const me = [state.login, state.myName].filter(Boolean).map((n) => n.toLowerCase());
  const mine = me.includes(ref.author.toLowerCase());
  document.dispatchEvent(new CustomEvent("rrd-activity", { detail: { author: ref.author, when: ref.when, mine } }));
}

/**
 * One file the branch changed and this tab has not touched: the branch's
 * copy into this tab's copy, and into the editor when it is the open file.
 * Whether the reader is at it is asked in the same hold of the guest as the
 * write. Asked before (as it was), a machine session's write then waited
 * for the guest -- a compile pass holds it for seconds -- while typing does
 * not wait, and the reader's keystrokes in the open file were replaced by
 * the branch's text. Saves take the guest too, so none lands inside the
 * hold; typing during the write itself is merged with the branch's text
 * when the two changed different lines, and otherwise the disk is put back
 * as it was and the file waits for its next save, which merges or asks
 * (pushProject()). A branch session's write does not wait (diskApply()).
 * @returns {Promise<"waiting"|"taken"|"close"|"reopen">} what the editor still owes
 */
async function takeIncomingFile(path, id, bytes, touched) {
  const held = async () => {
    if (touched(path)) return "waiting";
    const open = () => state.currentFile === path && !state.previewing;
    const seen = open() ? view.state.doc.toString() : null;
    const before = state.project.index.get(path);
    await writeLocalHeld(path, bytes);
    const text = bytes ? mergeableText(bytes) : null;
    const typed = open() && (seen === null ? state.dirty : view.state.doc.toString() !== seen);
    if (typed) {
      const now = view.state.doc.toString();
      const merged = seen !== null && text !== null ? merge3(seen, now, text) : null;
      if (merged && merged.clean) {
        // The disk and the index are the branch's; the editor, the branch's
        // and the reader's together, owed to the disk by the save typing set.
        state.project.index.set(path, id);
        view.dispatch({ changes: replacement(now, merged.text), annotations: [remoteChange.of(true), Transaction.addToHistory.of(false)] });
        return "taken";
      }
      // Put back, the index untouched: the next save meets the branch's
      // version as another writer's, and merges or asks.
      await writeLocalHeld(path, before ? await state.host.readObject(before) : null);
      return "waiting";
    }
    if (id) state.project.index.set(path, id); else state.project.index.delete(path);
    settleOne(path);
    if (state.currentFile !== path) return "taken";
    if (!bytes) return "close";
    if (text === null) return "reopen";
    // Here, in the hold: a keystroke after it would be replaced.
    showIncoming(path, text);
    return "taken";
  };
  return branchMode() ? held() : guestLock.run(held);
}

/**
 * Take the branch's changes to files this tab has not touched. Runs in the
 * sync queue, so it never overlaps a save of the same files.
 */
async function takeIncoming(heads = null) {
  if (!state.host || !state.project || !state.project.known || !state.syncable) return;
  if (!(branchMode() || state.booted) || state.machineStarting) return;
  const branch = currentBranch();
  if (!branch) return;
  const known = (commit) => commit === state.project.seenHead || !!(state.project.behind && state.project.behind.has(commit));
  // The listing (watchBranch()) already says whether the head moved: when
  // it has not, there is nothing to resolve.
  if (heads) {
    const head = heads.get(branch);
    if (!head || known(head)) return;
  }
  const ref = await state.host.resolveRef(branch);
  if (!ref) return;
  noteActivity(ref);
  // A head this tab has seen, or one it has moved past (a read that lags
  // the branch, as GitHub's do for seconds after a push): nothing new.
  if (known(ref.commit)) return;
  // The project folder's own id, where the host reads one level of a tree:
  // the same as last time, the head moved without the project (a machine
  // sync), and nothing is read.
  const treeId = await projectModule.projectTreeId(state.host, ref);
  if (treeId !== undefined && treeId === state.project.seenTree) {
    seenAt(ref.commit, treeId);
    return;
  }
  const theirs = treeId !== undefined
    ? await projectModule.projectIndexOfTree(state.host, treeId)
    : await projectModule.projectIndexAt(state.host, ref);
  const index = state.project.index;
  const touched = (path) => owedPaths().includes(path) || pendingSaves.snapshot().has(path) ||
    (state.currentFile === path && state.dirty) || !!(state.conflicts && state.conflicts.has(path));
  const take = [];
  let waiting = 0;
  for (const path of new Set([...index.keys(), ...theirs.keys()])) {
    if (index.get(path) === theirs.get(path) || !projectModule.isTreePath(path)) continue;
    if (touched(path)) waiting++;
    else take.push(path);
  }
  const taken = [];
  // Read together, written one by one: each read was a round trip in a row.
  const fetched = await projectModule.readBlobs(take.map((path) => theirs.get(path)).filter(Boolean),
    (id) => state.host.readObject(id), { concurrency: 6 });
  for (const path of take) {
    const id = theirs.get(path);
    const bytes = id ? fetched.get(id) : null;
    const outcome = await takeIncomingFile(path, id, bytes, touched);
    if (outcome === "waiting") { waiting++; continue; }
    taken.push(path);
    if (outcome === "close") await closeEditor();
    else if (outcome === "reopen") await openFile(path);
  }
  // A file left waiting is looked at again when the head next moves,
  // whatever moved it: the folder's id is kept only when none was.
  seenAt(ref.commit, waiting ? undefined : treeId);
  state.project.waiting = waiting;
  if (taken.length) {
    await refreshFiles();
    const who = ref.author ? ` from ${ref.author}` : "";
    log(`project: took ${taken.length} file${taken.length === 1 ? "" : "s"} changed on the branch${who}: ${taken.slice(0, 5).join(", ")}` +
        `${taken.length > 5 ? ", ..." : ""}`, "ok");
  }
  // This tab's edits to files the branch changed too merge on the next save.
  if (waiting) scheduleSync();
}

/**
 * The branch is seen at `commit` (its project folder `tree`, where known).
 * The head it replaces is kept as one this tab has moved past, so a read
 * that lags and answers it again is not taken for news: the files of that
 * older head would have replaced newer ones until the next round.
 */
function seenAt(commit, tree) {
  const project = state.project;
  if (project.seenHead && project.seenHead !== commit) {
    project.behind ??= new Set();
    project.behind.add(project.seenHead);
    if (project.behind.size > 32) project.behind.delete(project.behind.values().next().value);
  }
  project.seenHead = commit;
  project.seenTree = tree;
}

/**
 * The editor's 30-second check: the branch and its helper refs in one read
 * where the host lists them (GitHub's headsWithPrefix(): conditional, so a
 * round where nothing moved is a 304 its rate limit does not count),
 * handed to Review ("rrd-heads") for its -review ref, then takeIncoming().
 * The two used to read their refs each, every round: two requests for the
 * branch's head and four for the review record, about 720 an hour of
 * GitHub's 5,000 for a tab left open.
 */
async function watchBranch() {
  const host = state.host;
  const branch = currentBranch();
  let heads = null;
  if (host && branch && typeof host.headsWithPrefix === "function") {
    heads = (await host.headsWithPrefix(branch)).heads;
    document.dispatchEvent(new CustomEvent("rrd-heads", { detail: { host, branch, heads } }));
  }
  await takeIncoming(heads);
}

/**
 * watchBranch() in the sync queue, tried again next round. A failure is
 * said once until a round succeeds: offline, it was a warning every 30 s.
 */
function checkBranch() {
  const run = state.syncQueue.then(watchBranch, watchBranch);
  state.syncQueue = run.catch(() => {});
  return run.then(() => {
    if (!state.watchFailing) return;
    state.watchFailing = false;
    log("project: the branch can be read again; others' changes arrive as before", "ok");
  }, (err) => {
    if (state.watchFailing) return;
    state.watchFailing = true;
    log(`project: the branch could not be checked for others' changes (${err.message}); ` +
        `tried again every ${WATCH_MS / 1000} s, said again when it works`, "warn");
  });
}

setInterval(() => { if (document.visibilityState === "visible") checkBranch(); }, WATCH_MS);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") checkBranch();
  // A tab hidden may be one closing: its last compile is written now.
  else busytexCompiler.results?.flush();
});
// Asked for at once (the smoke test; a Sync answers too).
document.addEventListener("rrd-check-branch", () => { checkBranch(); });

$("sync").addEventListener("click", () => {
  // A sync from a tab that does not hold the lease is refused by the lease
  // itself; say why and how, rather than fail with its words.
  if (state.leaseWait) {
    status(`${state.leaseWait.branch} is held by ${state.leaseWait.holder}. Take over (above the editor) ` +
           "to save from this tab, or wait: it takes over by itself when that lease lapses.", "warn");
    return;
  }
  doSync({}).catch(report);
});

/**
 * An apk command line that changes what is installed, for the Console: past
 * apk's own options and an option's value (`apk -U add`, `apk -X <url> add`),
 * which src/guest/apk.sh reads the same way.
 */
const APK_CHANGE = /(^|[;&|(]\s*)apk\s+(?:-\S+\s+(?:[^-\s;&|]\S*\s+)?)*(add|del|upgrade|fix)\b/;

/**
 * An install changed the machine's disk: tens of megabytes, a minute or more
 * of upload, which waited for two idle minutes and was lost with the tab if
 * it closed first. The machine syncs now (planner.now()), the status bar
 * counts the upload, and leaving asks until it has landed.
 */
function installed(where) {
  if (!state.booted || !state.machine) return;
  state.installs++;
  log(`terminal: an install in ${where} changed the machine's disk; syncing it to the branch now`);
  shell.mark = diskCounts();
  shell.wrote = 0;
  planner.now();
}

/**
 * An install started in the terminal: the Shell's apk says so before it
 * changes anything (`installing`, src/guest/apk.sh), the Console's command
 * line before it runs. Until it ends the status bar says so, leaving asks,
 * and the idle sync waits (planner.hold()): the Shell's output was never
 * activity, and two quiet minutes into an install of minutes (python3,
 * 447 s) the idle sync paused apk and uploaded the half of it it found,
 * whose chunks the sync at the install's end uploaded again.
 */
function installStarted(where) {
  if (!state.booted || !state.machine) return;
  state.installing = { where, since: Date.now() };
  planner.hold(true);
  log(`terminal: an install started in ${where}; the idle sync waits for it to end`);
  renderSyncState();
}

/** The install ended, whether it worked (installed() follows) or not. */
function installEnded() {
  if (!state.installing) return;
  state.installing = null;
  planner.hold(false);
  renderSyncState();
}

/** An install is running in this tab's machine. */
function installRunning() {
  return !!(state.installing && state.booted && state.machine);
}

/** An install this session the branch does not have yet. */
function installOwed() {
  return !!(state.booted && state.machine && state.installs > state.installsSynced);
}

// --- what the terminal wrote outside the project ---------------------------------
//
// The page marks the machine owed when something it knows of changes: a save,
// a compile, a file under /project. A terminal command that changed the disk
// anywhere else -- pip install, tlmgr install, an apk add that failed half
// way, alpine-repos, a file in the home folder -- marked nothing: the status
// bar said synced, hiding the tab synced nothing (the planner's hidden() only
// runs an owed sync), leaving did not ask, and closing the tab lost it. The
// disk device sees every write the guest makes, whoever made it, and keeps
// the ranges no sync has captured yet (pending()); those are what is owed.

/** At least this much written by one terminal command syncs at once, as an install does. */
const TERMINAL_SYNC_BYTES = 8 * 1024 * 1024;

/**
 * Below this a command's writes are owed to the branch but not asked about
 * when leaving: ash writes its history file after every command line, a
 * block or two, and "Leave site?" after an `ls` would teach the question to
 * be ignored. Such a write still syncs after two idle minutes, when the tab
 * is hidden, or on Sync.
 */
const TERMINAL_OWED_BYTES = 64 * 1024;

/** The disk device's write counters while a machine runs, else null. */
function diskCounts() {
  const stats = state.booted && state.device && state.device.stats;
  return stats ? { writes: stats.writes, bytes: stats.bytes } : null;
}

/** The guest wrote what no sync has captured yet. */
function diskUncaptured() {
  return !!(state.booted && state.device && typeof state.device.pending === "function" &&
    state.device.pending().length > 0);
}

/**
 * Whatever wrote to the disk -- a program left running in the background, a
 * file written back after the terminal's watch ended -- the machine owes a
 * sync once the guest has written something no sync has captured. Asked
 * every few seconds once the terminal has run something this session (the
 * page's own writes are owed by what made them): the counter costs nothing
 * to read.
 */
const diskSeen = { writes: -1 };
function noticeDiskWrites() {
  if (!state.terminalUsed) return;
  const counts = diskCounts();
  if (!counts || counts.writes === diskSeen.writes) return;
  diskSeen.writes = counts.writes;
  if (diskUncaptured()) planner.machineChanged();
}
setInterval(noticeDiskWrites, 5000);

/**
 * After a terminal command (or a quiet moment in one): what it wrote to the
 * disk since `since`, with the guest's cache written out first so the
 * device has seen it. Writes no sync has captured are owed to the branch
 * (the planner's machineChanged()); `before` is what the same command wrote
 * by its last quiet moment, and once the two pass TERMINAL_OWED_BYTES the
 * change is the terminal's: the status bar says so, and leaving asks until
 * a sync carries it (terminalOwed()). Returns the bytes written since `since`.
 */
async function terminalWrote(since, where, before = 0) {
  if (!since) return 0;
  state.terminalUsed = true;
  // The command's writes may still be in the guest's page cache; written
  // out, the device counts them. A sync would flush them anyway.
  await fsModule.rc(guestRun, "sync").catch(() => {});
  const now = diskCounts();
  if (!now || now.writes === since.writes || !diskUncaptured()) return 0;
  planner.machineChanged();
  const bytes = Math.max(0, now.bytes - since.bytes);
  if (before + bytes >= TERMINAL_OWED_BYTES) {
    state.terminalChanges++;
    if (before < TERMINAL_OWED_BYTES) {
      log(`terminal: a command in ${where} is writing to the machine's disk outside the project; the branch is owed it`);
    }
  }
  return bytes;
}

/** Something the terminal changed this session that the branch does not have yet. */
function terminalOwed() {
  return installOwed() ||
    !!(state.booted && state.machine && state.terminalChanges > state.terminalChangesSynced);
}

/** A large write by one command is synced now, as an install is, not after two idle minutes. */
function syncLargeWrite(bytes, where) {
  if (bytes < TERMINAL_SYNC_BYTES || !state.booted || !state.machine) return;
  log(`terminal: syncing what the command in ${where} wrote to the branch now`);
  planner.now();
}

async function doSync({ autosave = false, lane = "full" } = {}) {
  // One sync at a time: the debounced autosave can be in flight when the Sync
  // button is pressed, and two syncs racing on one branch spend their conflict
  // replays on each other. Every caller joins the same queue, and the button
  // answers for the whole wait, not just for its own turn.
  if (!autosave) $("sync").disabled = true;
  const run = state.syncQueue.then(
    () => doSyncOnce({ autosave, lane }),
    () => doSyncOnce({ autosave, lane })
  );
  state.syncQueue = run.catch(() => {});
  return run.finally(() => { if (!autosave) $("sync").disabled = false; });
}

async function doSyncOnce({ autosave = false, lane = "full" } = {}) {
  if (branchMode()) {
    state.syncing = true;
    try { return await branchSync({ autosave }); } finally { state.syncing = false; renderSyncState(); }
  }
  if (!state.machine) return;
  // The sync holds the guest while it reads it: the unmount, the flush and
  // the snapshot must not have a compile pass or a terminal command between
  // them. It lets go once the disk and the project files are read
  // (syncHeld()), not when the commits land: the uploads, ref updates and
  // conflict replays are network, and holding the guest through them kept a
  // compile clicked after one at "waiting for the machine…" for as long as
  // the host took. The release is idempotent; this one covers every
  // early return and throw.
  const release = await guestLock.acquire();
  state.syncing = true;
  try {
    return await syncHeld({ autosave, lane, release });
  } finally {
    state.syncing = false;
    // Drawn now, not at the next tick: for up to a second the bar still said
    // "uploading the install: 25 of 25" after the upload had landed.
    renderSyncState();
    release();
  }
}

/** The document's paths this tab changed that the branch's project/ lacks. */
function owedPaths() {
  if (!state.project) return [];
  return [...state.project.dirty].filter((path) => !projectModule.isBuildOutput(path) && projectModule.isTreePath(path));
}

/**
 * What this tab has not put on the branch, beside the Sync button: text not
 * yet saved, files the project lane owes, a sync under way. Read once a
 * second -- a keystroke, a save, a scan, a compile and a sync each change
 * it, and a timer costs less than telling it from every one of them.
 */
function renderSyncState() {
  const el = $("syncstate");
  if (!(state.booted || state.branchSession) || !state.project) {
    el.textContent = "";
    return;
  }
  const owed = state.project.known ? owedPaths() : [];
  let text = "synced";
  let owing = false;
  let title = "Everything this tab changed is on the branch.";
  const upload = state.upload;
  if (installRunning() && !(state.syncing && upload && upload.total >= UPLOAD_SHOWN)) {
    const minutes = Math.floor((Date.now() - state.installing.since) / 60000);
    text = "installing…";
    owing = true;
    title = `An install is running in ${state.installing.where}` + (minutes ? ` (${minutes} min so far)` : "") +
      ": it syncs to the branch as soon as it ends. Closing the tab before then loses it.";
  } else if (state.syncing && upload && upload.total >= UPLOAD_SHOWN) {
    // A large machine sync, an install's usually. The time left is the
    // upload's own pace so far: a piece a request on GitHub at the governor's
    // rate, a batch a request on GitLab and Forgejo, where 150 a minute was
    // minutes off. Until ten seconds of it, no guess.
    const elapsed = (Date.now() - upload.since) / 60000;
    const left = upload.done && elapsed >= 1 / 6
      ? Math.ceil((upload.total - upload.done) * elapsed / upload.done) : null;
    const what = installOwed() ? "the install" : terminalOwed() ? "the disk" : "";
    text = `${what ? `uploading ${what}` : "syncing"}: ${upload.done} of ${upload.total}`;
    owing = !!what;
    title = `Putting the machine's disk on the branch: ${upload.done} of ${plural(upload.total, "piece")} of up to 256 KB sent` +
      (left === null ? "" : left > 1 ? `, about ${left} minutes left` : ", under a minute left") +
      (owing ? `. Closing the tab before it is done loses what ${installOwed() ? "was installed" : "the terminal changed"}.` : ".");
  } else if (state.syncing) {
    text = "syncing…";
    title = "Putting this machine's changes on the branch.";
  } else if (terminalOwed() && state.syncable) {
    const install = installOwed();
    text = install ? "install not synced" : "disk not synced";
    owing = true;
    title = `${install ? "What was installed" : "What the terminal changed outside the project"} is on this tab's ` +
      "machine only: it syncs after two idle minutes, when the tab is hidden, or on Sync. Closing the tab first loses it.";
  } else if (state.dirty || pendingSaves.size) {
    text = "unsaved";
    owing = true;
    title = "Edits not on the machine's disk yet: they are saved two seconds after typing stops (Ctrl+S saves now).";
  } else if (!state.syncable) {
    text = "not syncing";
    owing = owed.length > 0;
    title = "This tab does not hold the branch's lease (yet), so it writes nothing to the branch.";
  } else if (owed.length) {
    text = `${owed.length} to sync`;
    owing = true;
    title = `${owed.slice(0, 8).join(", ")}${owed.length > 8 ? ", …" : ""}: committed to the branch ` +
      "fifteen seconds after the last edit, or press Sync.";
  } else if (planner.machineOwed) {
    title = "The document's files are on the branch. The machine's disk -- build files, installed " +
      "packages -- follows after two idle minutes, when the tab is hidden, or on Sync.";
  }
  if (el.textContent !== text) el.textContent = text;
  el.title = title;
  el.className = `syncstate${owing ? " owed" : ""}`;
}
setInterval(renderSyncState, 1000);
/** A machine sync of at least this many pieces shows its count; a smaller one is over in a blink. */
const UPLOAD_SHOWN = 8;

/**
 * Leaving with work only this tab holds: the browser's own "Leave site?"
 * question. Unsaved text and files the project lane owes go with the tab
 * (AGENTS.md: closing it before syncing loses the dirty set). The machine
 * lane's own changes are not asked about -- hiding the tab already syncs
 * them, and the document's files are what a writer loses. Switch branch
 * syncs first and asks its own question.
 */
addEventListener("beforeunload", (event) => {
  if (state.leaving || !(state.booted || state.branchSession) || !state.project) return;
  // A leave taken while the machine was busy writes behind the guest lock and
  // clears the editor's dirty flag to do it; that queued write is owed too, and
  // has to ask before the tab goes.
  // What the terminal changed (an install, pip, a file in the home folder) is
  // the one change of the machine lane's asked about: only this tab's machine
  // holds it until its sync lands, and no scan of the project sees it.
  if (!state.dirty && !pendingSaves.size && !queuedLeaveWrites.size &&
      !(state.project.known && owedPaths().length) && !terminalOwed() && !installRunning()) return;
  event.preventDefault();
  event.returnValue = "";
});

async function syncHeld({ autosave, lane, release = () => {} }) {
  if (state.dirty) await saveNow();
  await writePendingSaves();
  clearTimeout(state.syncTimer);
  // The fast lane: the document's files only. The planner chose it, but the
  // guards are read again here -- the branch must exist (a project-only
  // first commit has no manifest) and the lease must be vouched for (this
  // lane does not read it). Either missing, it is a full sync after all.
  if (lane === "project" && state.machine.head && state.keeper && state.keeper.holds()) {
    const prepared = await readProjectChanges();
    release();
    if (!await pushProject(prepared)) planner.projectFailed();
    return { project: true };
  }
  let result;
  // The shell's programs are held still while the disk is read: they write
  // to it without the guest's lock, and a write between the flush and the
  // capture would land half in this commit.
  const paused = await pauseShell();
  try {
    await recordProjectBase();
    // The project's files are read with the guest still held, beside the
    // disk the machine commit captures -- the same bytes as reading them
    // after it, which is when they used to be read, still holding the guest.
    const project = await readProjectChanges();
    await releaseChrootMounts();
    state.chrootReady = false;
    // What the planner had heard of when the disk was read: a compile or a
    // save that lands while the commits are out is still owed afterwards.
    let mark;
    let installsRead = state.installs;
    let terminalRead = state.terminalChanges;
    // An install's sync was "autosave" in the branch's history like any
    // other; it says what it carries now, still in the machine lane's words
    // (MACHINE_MESSAGE in src/tex/project.js).
    const carries = installOwed() ? "installed packages" : terminalOwed() ? "terminal changes" : "";
    try {
      result = await state.machine.sync({
        message: carries ? `autosave: ${carries}` : autosave ? "autosave" : undefined,
        onCaptured: () => {
          mark = planner.captured();
          installsRead = state.installs;
          terminalRead = state.terminalChanges;
          if (paused) resumeShell();
          release();
        },
        onUpload: (progress) => {
          state.upload = { ...progress, since: state.upload ? state.upload.since : Date.now() };
          renderSyncState();
        }
      });
    } finally {
      state.upload = null;
    }
    // What the sync read is on the branch now, the installs before it included.
    state.installsSynced = Math.max(state.installsSynced, installsRead);
    state.terminalChangesSynced = Math.max(state.terminalChangesSynced, terminalRead);
    if (result.skipped) {
      if (!autosave) status("Nothing to sync.", "idle");
    } else {
      log(`${plural(result.chunks, "chunk")}, ${result.uploaded} uploaded, ` +
          `${(result.bytesUploaded / 1048576).toFixed(2)} MB in ${result.seconds.toFixed(1)} s ` +
          `-> ${result.commit.slice(0, 8)}`, "ok");
      if (!autosave) status(`Synced to ${result.commit.slice(0, 8)}.`, "ok");
    }
    // The machine is on the branch; put its document there too, as files.
    // A project commit that did not land is still owed: synced() would
    // otherwise clear every timer, and the branch's project/ waited for the
    // next edit to be tried again.
    const landed = await pushProject(project);
    planner.synced(mark);
    if (!landed) planner.projectFailed();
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
  } finally {
    // A sync that failed before its capture lets the shell go here.
    if (paused) resumeShell();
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
    // The machine's branch, not the form's: the field stays editable after
    // boot, and a site named from it would land beside some other branch.
    const owner = state.host.owner;
    const repo = state.host.repo;
    const siteBranch = `${currentBranch()}-site`;
    const job = state.lastResult.job || jobName();
    // Everything interpolated is escaped: a job name may hold <, & or quotes.
    const index =
      "<!doctype html><meta charset=utf-8>" +
      `<title>${escapeHtml(job)}</title>` +
      "<body style=\"font:15px ui-monospace,monospace;max-width:64ch;margin:40px auto\">" +
      `<h1>${escapeHtml(job)}</h1>` +
      `<p><a href="./paper.pdf\">The compiled paper (PDF)</a></p>` +
      `<p>Published from <code>${escapeHtml(owner)}/${escapeHtml(repo)}</code>, ` +
      `branch <code>${escapeHtml(siteBranch)}</code>.</p>` +
      "</body>";
    const orphan = !!(state.host.constructor.capabilities &&
                      state.host.constructor.capabilities.orphanCommit);
    const result = await publish({
      host: state.host,
      branch: siteBranch,
      orphan,
      message: `publish ${job}`,
      files: [
        { path: "index.html", bytes: toBytes(index) },
        { path: "paper.pdf", bytes: state.lastResult.pdf }
      ]
    });
    log(`published ${plural(result.files, "file")} to ${siteBranch} at ${result.commit.slice(0, 8)}`, "ok");
    if (!orphan) {
      // GitLab and Forgejo have no parentless commit; the site branch keeps a
      // history instead of being replaced each time.
      log(`${state.host.constructor.name} cannot replace a branch's history, so this ` +
          "publish is a new commit on the site branch", "warn");
    }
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

function applyPanel({ keep = true } = {}) {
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
  if (!keep) return;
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
  if (tab === "term") {
    if (terminalMode() === "shell") { shellViewFocus(); startShell(); }
    else if (state.booted || state.branchSession) $("termInput").focus();
  }
  if (tab === "boot") captureDmesgOnce();
  if (tab === "log") renderRawLog();
}

/**
 * The last compile's log in the Log tab, as the engine wrote it -- BusyTeX's
 * record of every run for the WASM lane, bibtex's and xdvipdfmx's included
 * -- with error lines and warnings marked and the first error in view. The
 * diagnostics list is what the parser made of it; this is the transcript
 * itself, for what the parser does not read. Drawn when the tab is shown and
 * when a compile lands while it is, once a result.
 */
let rawLogShown;
function renderRawLog() {
  const result = state.lastResult;
  if (rawLogShown === result) return;
  rawLogShown = result;
  const pre = $("rawlog");
  pre.textContent = "";
  const text = result ? String(result.rawLog || result.logText || "") : "";
  if (!text) {
    pre.textContent = result ? "This compile left no log." : "No compile yet: the last compile's log shows here.";
    return;
  }
  // Marked a line at a time; a log of megabytes is shown as it is.
  if (text.length > 4 * 1048576) { pre.textContent = text; return; }
  const out = document.createDocumentFragment();
  let plain = [];
  const flush = () => { if (plain.length) { out.append(plain.join("\n") + "\n"); plain = []; } };
  for (const line of text.split(/\r?\n/)) {
    const kind = line.startsWith("! ") ? "err" : /Warning:|^Overfull |^Underfull /.test(line) ? "warn" : null;
    if (!kind) { plain.push(line); continue; }
    flush();
    const mark = document.createElement("span");
    mark.className = kind;
    mark.textContent = line + "\n";
    out.append(mark);
  }
  flush();
  pre.append(out);
  const first = pre.querySelector(".err");
  pre.scrollTop = first ? Math.max(0, first.offsetTop - pre.clientHeight / 3) : 0;
}

$("compilestate").addEventListener("click", () => showPanel("log"));

for (const tab of document.querySelectorAll("#panel .tab")) {
  tab.addEventListener("click", () => showPanel(tab.dataset.pane));
}
$("panelToggle").addEventListener("click", () => {
  panel.collapsed = !panel.collapsed;
  applyPanel();
});
$("panelClear").addEventListener("click", () => {
  if (panel.tab === "term") {
    // The Shell's own screen when it is the one shown; the Console's otherwise.
    if (terminalMode() === "shell" && shell.view) { shell.view.clear(); shell.view.focus(); }
    else if (state.terminal) state.terminal.clear();
  } else if (panel.tab === "console") {
    $("log").innerHTML = "";
  } else if (panel.tab === "log") {
    // Until the next compile, which draws its own.
    $("rawlog").textContent = "";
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
      applyPanel({ keep: false });
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("lostpointercapture", () => { grip.removeEventListener("pointermove", move); applyPanel(); }, { once: true });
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
  delete $("bootlog").dataset.placeholder;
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
      { until: fsModule.ended, timeoutMs: 30000 });
    const bytes = await state.emulator.read_file(name);
    const text = new TextDecoder().decode(bytes).trimEnd();
    if (text) {
      appendBootLog("");
      appendBootLog("--- kernel ring buffer (dmesg) ---");
      for (const line of text.split(/\r?\n/)) appendBootLog(line);
    }
    await guestRun(`rm -f /mnt/${name}; echo rc=$?`,
      { until: fsModule.ended, timeoutMs: 30000 });
  } catch { /* a convenience, not a promise */ }
}

/**
 * The ring buffer into the Boot log, once, when that tab is first shown
 * after a boot -- or at the end of the boot, if it is showing then. It holds
 * the guest like any operation, so it never lands between another one's
 * commands.
 */
function captureDmesgOnce() {
  if (!state.dmesgOwed || !state.bootDone) return;
  state.dmesgOwed = false;
  guestLock.run(captureDmesg).catch(() => {});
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
/** The command holds the guest: only then is Ctrl+C this command's. */
let termRunning = false;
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
  if (branchMode()) {
    $("termInput").placeholder = "the machine is off: a command starts it (about 10 to 20 s), then runs at /project";
    return;
  }
  const open = state.currentFile ? `; ${state.currentFile} is open` : "";
  $("termInput").placeholder =
    `command: runs in the machine's TeX chroot at /project${open}; ↑ history`;
}

/** The chroot's resolver line, written once a boot when the disk's differs. */
async function ensureResolver() {
  if (state.resolverSet) return;
  const conf = `${fsModule.MOUNTPOINT}/etc/resolv.conf`;
  await guestRun(`grep -qx '${RESOLVER}' ${conf} 2>/dev/null || echo '${RESOLVER}' > ${conf}`);
  state.resolverSet = true;
}

async function runTerminalCommand(line) {
  if (!line.trim()) return;
  if (termBusy) {
    // Not silently: the line stays in the box, and the way out is named.
    status("A command is still running; Ctrl+C interrupts it.", "warn");
    return;
  }
  if (!state.booted) {
    if (!state.branchSession && !state.machineStarting) { status("Boot a machine first.", "bad"); return; }
    try { if (!await needMachine("the terminal")) return; } catch (err) { report(err); return; }
  }

  // The command runs inside the machine's TeX chroot, in /project: that is
  // where the .tex files live and where pdflatex and bibtex can be found, so
  // `ls` lists the paper and `pdflatex the-file.tex` just works. Each line is
  // its own invocation, so a `cd` halfway through one cannot strand the next.
  // The page's own commands (SHELL_TOOLS) come first on its PATH, as in the
  // Shell: without them `apk add` was /sbin/apk's "no such package" on a
  // machine with no repository, and alpine-repos was not there to fix it.
  const command = `PATH=${SHELL_BIN}:$PATH; cd /project && ${line.trim()}`;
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
  let release = null;
  try {
    // A compile or a sync may hold the guest. Until this command has the
    // turn, Ctrl+C must not go down the console: it would interrupt theirs.
    stopWarmup();
    if (guestLock.busy) $("termInput").placeholder = "waiting for the machine…";
    release = await guestLock.acquire();
    termRunning = true;
    $("termInput").placeholder = "running… (Ctrl+C interrupts)";
    // Sync unmounts the chroot's kernel mounts; put them back before using it.
    if (!state.chrootReady) await ensureChroot();
    // The chroot's resolver is the router, where v86 answers DNS
    // (src/net/bridge.js). Written whether or not the internet is on: off, a
    // name that resolves reaches the gate and is told why, where one that
    // does not was "bad address". Asked once a boot, written only if the
    // disk's line differs: a disk change once per machine.
    await ensureResolver();
    await installShellTools();
    // The disk as the command finds it: what the page wrote above is not its.
    const disk = diskCounts();
    // The Console is not a terminal, so its apk says nothing to the page
    // (src/guest/apk.sh); the command line says an install starts instead.
    if (APK_CHANGE.test(line)) installStarted("the Console");
    // Sent on the console rather than through alpine.inside(): a run the user
    // can interrupt has to end when the interrupt lands, and the `rc=` marker
    // never comes once Ctrl+C has killed the line that would have printed it.
    // So completion is the marker or, only after an interrupt, the prompt.
    const output = await guestRun(wire, {
      timeoutMs: 10 * 60 * 1000,
      until: (tail) => fsModule.ended(tail) || (termInterrupted && fsModule.atPrompt(tail))
    });
    if (state.installing && state.installing.where === "the Console") installEnded();
    const exits = output.match(/rc=(\d+)/g);
    const code = exits ? Number(exits[exits.length - 1].slice(3)) : null;
    if (code === null) log("terminal: interrupted", "warn");
    else if (code !== 0) log(`terminal: "${line.trim()}" exited ${code}`, "warn");
    // A command can create, rewrite or remove project files; the tree, the
    // project lane and the open buffer all hear about it here.
    const changes = await refreshFiles();
    const touched = changes.changed.length + changes.removed.length;
    if (touched) {
      log(`terminal: ${touched} project file${touched === 1 ? "" : "s"} changed`);
      scheduleSync();
    }
    await reconcileOpenFile(changes);
    // What it wrote outside the project, which the scan above does not see.
    const wrote = await terminalWrote(disk, "the Console");
    // The Console is not a terminal, so its apk says nothing to the page
    // (src/guest/apk.sh); the command line says it instead.
    if (code === 0 && APK_CHANGE.test(line)) installed("the Console");
    else syncLargeWrite(wrote, "the Console");
  } catch (err) {
    // A run can fail while its command still owns the console: the timeout
    // leaves the program waiting, not the shell. One Ctrl+C hands it back;
    // without it the next line would be typed into that program.
    if (termRunning) interruptGuest();
    log("terminal: " + err.message, "bad");
  } finally {
    if (state.installing && state.installing.where === "the Console") installEnded();
    release?.();
    termRunning = false;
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
    if (!termRunning) {
      status("The command has not started: the machine is busy with another operation.", "warn");
      return;
    }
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

// --- the shell: the terminal panel's interactive terminal ----------------------
//
// The console above is the page's: compiles, syncs and file reads go down it
// one command at a time, each waited for by a marker, so a command typed into
// the line box runs with no input (`</dev/null`) and a program that reads keys
// -- vi, less, top, a y/n question, Python's prompt -- cannot work there. A
// program left reading the console would also hold every compile behind it.
//
// So the shell has a serial port of its own: the machine's second (ttyS1,
// v86's `uart1`), with a login shell on it inside the TeX chroot, in
// /project. Keys go to it as a terminal sends them, and what comes back is
// drawn on a full-screen grid (src/ui/screen.js, src/ui/shell.js); the
// page's own commands stay on the first port and never meet it. The shell is
// started on that port by one console command (`setsid`, so the port is its
// controlling terminal and Ctrl+C and job control work), in a loop that
// starts another when one exits. The window's size goes to the port with
// `stty rows cols`, and the shell's session is sent SIGWINCH; busybox's
// programs ask the terminal for its size where the port has none.
//
// The line box is kept, as the Console: chosen in the switch at the start of
// the input row (this browser's `tex.terminal`), and taken by itself when the
// machine has no second port -- a machine restored from a saved state made
// before it (image.json's `state.uart1`), which v86 cannot give one.
//
// Two things the line box did after each command are done here after the
// shell has been quiet a moment following an Enter: the project's files are
// scanned for what the shell changed (the tree, the open file, the project
// lane). And a sync holds the shell's programs still (SIGSTOP to its session,
// then SIGCONT) while it reads the disk, since they write without the guest's
// lock; a shell at its idle prompt is left to take keys, and only an Enter
// waits (pauseShell(), src/guest/shellhold.js).

const TERMINAL_KEY = "tex.terminal";
const SHELL_SID = "/tmp/rrd-shell.sid";
/**
 * The page's own commands for the shell, in the tmpfs over the chroot's /run
 * (the preamble formats' tmpfs, which a sync leaves mounted): memory only, so
 * they never reach the disk or a sync, and every boot writes them again. On
 * the shell's PATH through ENV (shellSpawn()).
 */
const SHELL_BIN = "/run/rrd-bin";
const SHELL_TOOLS = {
  "latex-rain": "../src/guest/latex-rain.sh",
  "alpine-repos": "../src/guest/alpine-repos.sh",
  // Ahead of /sbin/apk on the shell's PATH: the first install sets up Alpine's repositories itself.
  apk: "../src/guest/apk.sh",
  // The machine has no speaker the page hears: its tones are played by the page (src/ui/beep.js).
  beep: "../src/guest/beep.sh"
};
let shellToolBytes = null;

/** Write the shell's commands for this machine, once a boot. Never fatal: the shell is the point. */
async function installShellTools() {
  if (shell.toolsFor === state.emulator) return;
  try {
    shellToolBytes ??= Promise.all(Object.entries(SHELL_TOOLS).map(async ([name, path]) => {
      const response = await fetch(new URL(path, import.meta.url));
      if (!response.ok) throw new Error(`${path}: ${response.status}`);
      return [name, new Uint8Array(await response.arrayBuffer())];
    }));
    const tools = await shellToolBytes.catch((err) => { shellToolBytes = null; throw err; });
    if (!await preambleModule.ensureFormatDir(guestRun)) throw new Error("no tmpfs over the chroot's /run");
    const dir = SHELL_BIN.slice(1);
    // First on the PATH, so the page's apk stands in for /sbin/apk (src/guest/apk.sh).
    const env = new TextEncoder().encode(`case ":$PATH:" in *:${SHELL_BIN}:*) ;; *) PATH="${SHELL_BIN}:$PATH" ;; esac\n`);
    for (const [name, bytes] of [...tools, ["env", env]]) {
      await texFiles.writeDiskFile(guestRun, state.emulator, { path: `${dir}/${name}`, bytes });
    }
    const names = Object.keys(SHELL_TOOLS).map((name) => `${fsModule.MOUNTPOINT}${SHELL_BIN}/${name}`).join(" ");
    const made = await fsModule.rc(guestRun, `chmod 755 ${names}`);
    if (!made.ok) throw new Error(String(made.output).trim());
    shell.toolsFor = state.emulator;
  } catch (err) {
    log(`terminal: the shell's own commands (${Object.keys(SHELL_TOOLS).join(", ")}) were not written: ${err.message}`, "warn");
  }
}
const shell = {
  view: null, started: false, starting: null,
  // The keys on their way to the port, held back from an Enter on while a
  // sync reads the disk, and the holds themselves (src/guest/shellhold.js,
  // made below); and whether a command has been sent that the empty prompt
  // has not yet been seen to end: the output batches drawn so far, and how
  // many there were when the command was sent.
  gate: new InputGate((bytes) => { if (state.emulator && shell.started) state.emulator.serial_send_bytes(1, bytes); }),
  hold: null, submitted: false, outputSeq: 0, submittedAt: 0, speaker: new Speaker(),
  bytes: [], flush: 0, refreshTimer: 0, watchUntil: 0, sizeTimer: 0,
  // The disk's counters at the running command's last quiet moment (from its
  // start, shellCommandStarted(); null back at the prompt), and what it has
  // written since it started, for terminalWrote().
  mark: null, wrote: 0
};
shell.hold = new ShellHold({
  rc: (command) => fsModule.rc(guestRun, command), sidFile: SHELL_SID, gate: shell.gate,
  // Read by the smoke test: "stopped", "keys" (only an Enter waits) or null.
  onChange: (holding) => { state.shellHold = holding; }
});

/**
 * Keys for the Shell, the reader's and the page's own (runInShell()) alike:
 * through the gate a sync closes, and an Enter marks a command running. The
 * File menu's commands went to the port directly, so one chosen during a
 * sync's hold of an idle Shell ran at once, with /proc and /dev down.
 */
function typeIntoShell(bytes) {
  if (submits(bytes)) {
    shell.submitted = true;
    shell.submittedAt = shell.outputSeq;
  }
  shell.gate.write(bytes);
}

/** The terminal this browser chose: the shell unless the Console was. */
function terminalMode() {
  try { if (localStorage.getItem(TERMINAL_KEY) === "console") return "console"; } catch { /* no storage */ }
  return state.shellPort === false ? "console" : "shell";
}

/** Whether the terminal panel is in front, where the shell is seen. */
function terminalShown() {
  return panel.tab === "term" && !panel.collapsed && terminalMode() === "shell";
}

/** The Shell/Console switch at the start of the input row, made here so both pages have it. */
function terminalSwitch() {
  if (document.getElementById("termMode")) return;
  const group = document.createElement("span");
  group.id = "termMode";
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "Terminal");
  group.style.cssText = "display:inline-flex;flex:none;gap:0;margin-right:6px";
  // The chosen one looks chosen: aria-pressed alone drew both alike. The
  // accent's ink on the surface, as the panel's active tab (both pages).
  if (!document.getElementById("termModeStyle")) {
    const style = document.createElement("style");
    style.id = "termModeStyle";
    style.textContent = '#termMode button[aria-pressed="true"] { color: var(--accent); border-color: var(--accent); ' +
      "box-shadow: inset 0 -2px 0 var(--accent); font-weight: 600; }";
    document.head.appendChild(style);
  }
  for (const [id, label, title] of [
    ["termModeShell", "Shell", "An interactive shell in the machine: vi, less, top, prompts and Ctrl+C work as in any terminal (Ctrl+arrows jump words, Ctrl+Backspace and Ctrl+Delete delete them, Shift+PageUp scrolls back; Ctrl+W, Ctrl+T and Ctrl+N are the browser's. apk add installs from Alpine, setting up its repositories the first time; latex-rain is a game)"],
    ["termModeConsole", "Console", "The machine's console and a command line: one command at a time, run with no input"]
  ]) {
    const button = document.createElement("button");
    button.id = id;
    button.type = "button";
    button.className = "btn";
    button.textContent = label;
    button.title = title;
    button.style.cssText = "flex:none;padding:2px 9px;font-size:12px";
    button.addEventListener("click", () => {
      const mode = id === "termModeShell" ? "shell" : "console";
      try { localStorage.setItem(TERMINAL_KEY, mode); } catch { /* the choice lasts the page */ }
      applyTerminalMode();
      if (terminalMode() === "shell") { shellViewFocus(); startShell(); }
      else $("termInput").focus();
    });
    group.appendChild(button);
  }
  $("termrow").insertBefore(group, $("termrow").firstChild);
}

/** Show the chosen terminal: the shell's grid, or the console and its line box. */
function applyTerminalMode() {
  terminalSwitch();
  const shellOn = terminalMode() === "shell";
  if (shellOn) ensureShellView();
  $("term").style.display = shellOn ? "none" : "";
  $("termprompt").style.display = shellOn ? "none" : "";
  $("termInput").style.display = shellOn ? "none" : "";
  if (shell.view) shell.view.el.style.display = shellOn ? "" : "none";
  const shellButton = $("termModeShell");
  shellButton.setAttribute("aria-pressed", String(shellOn));
  $("termModeConsole").setAttribute("aria-pressed", String(!shellOn));
  shellButton.disabled = state.shellPort === false;
  shellButton.title = state.shellPort === false
    ? "This machine was restored from a saved state made without the shell's serial port; the console is its terminal"
    : "An interactive shell in the machine: vi, less, top, prompts and Ctrl+C work as in any terminal (Ctrl+arrows jump words, Ctrl+Backspace and Ctrl+Delete delete them, Shift+PageUp scrolls back; Ctrl+W, Ctrl+T and Ctrl+N are the browser's. apk add installs from Alpine, setting up its repositories the first time; latex-rain is a game)";
  if (shellOn) { shellNotice(); requestAnimationFrame(() => shell.view && shell.view.fit()); }
}

function ensureShellView() {
  if (shell.view) return shell.view;
  const pane = $("term").parentNode;
  shell.view = new ShellView(pane, {
    send: typeIntoShell,
    onResize: () => sizeShell(),
    // The Shell's apk, after an install that worked (src/guest/apk.sh), and
    // its beep (src/guest/beep.sh), which the machine itself cannot sound.
    onCommand: (words) => {
      const tone = beepOf(words);
      if (tone) shell.speaker.play(tone);
      else if (words === "installing") installStarted("the Shell");
      else if (words === "installed") { installEnded(); installed("the Shell"); }
      else if (words === "install-ended") installEnded();
    },
    onKey: (event) => {
      if (!state.booted) {
        // The machine is off: Enter starts it, as a command in the line box does.
        if (event.key === "Enter" && !state.machineStarting) needMachine("the terminal").catch(report);
        return true;
      }
      if (!shell.started) { startShell(); return true; }
      if (event.key === "Enter") { shell.watchUntil = Date.now() + 60000; shellCommandStarted(); }
      return false;
    }
  });
  pane.insertBefore(shell.view.el, $("termrow"));
  return shell.view;
}

function shellViewFocus() {
  if (terminalMode() === "shell") ensureShellView().focus();
}

/** What the grid says while there is no shell to type into. */
function shellNotice() {
  if (!shell.view) return;
  if (!state.booted) {
    shell.view.notice(state.machineStarting || document.documentElement.dataset.machine === "starting"
      ? "The machine is starting…"
      : "The machine is off. Press Enter here, or Start the machine, to start it (about 10 to 20 s); the shell opens at /project.");
  } else if (!shell.started) {
    shell.view.notice(shell.starting ? (guestLock.busy ? "Waiting for the machine…" : "Starting the shell…") : "Press a key to start the shell.");
  } else {
    shell.view.notice("");
  }
}

/** The machine's second port, wired to the view: its bytes drawn a batch at a time. */
function wireShell(emulator) {
  installEnded();
  shell.started = false;
  shell.starting = null;
  if (!state.shellPort) {
    log("terminal: this machine was restored from a state saved without the shell's serial port, so the terminal is the Console", "warn");
    applyTerminalMode();
    return;
  }
  if (shell.view) shell.view.reset();
  shell.hold.reset();
  shell.submitted = false;
  emulator.add_listener("serial1-output-byte", (byte) => {
    // Before a shell is on it the port has only noise (a byte at boot).
    if (state.emulator !== emulator || (!shell.started && !shell.starting)) return;
    shell.bytes.push(byte);
    if (!shell.flush) {
      shell.flush = setTimeout(() => {
        shell.flush = 0;
        const bytes = Uint8Array.from(shell.bytes);
        shell.bytes = [];
        ensureShellView().write(bytes);
        shell.outputSeq++;
        shellOutput();
      }, 0);
    }
  });
  applyTerminalMode();
}

/** The console command that puts a login shell on the second port, in a loop. */
function shellSpawn(rows, cols) {
  // ENV is read by the interactive shell after Alpine's profile, which sets
  // PATH afresh: it adds the page's own commands (SHELL_TOOLS, in SHELL_BIN).
  const inner = `cd /project 2>/dev/null; export HOME=/root TERM=xterm-256color ENV=${SHELL_BIN}/env; exec /bin/sh -l`;
  // -ixon: Ctrl+S froze the shell's output until a Ctrl+Q (XON/XOFF flow
  // control, on in `stty sane`), the trap for anyone who presses it to save;
  // off, it reaches the program (nano saves with it).
  // The size is set once the loop holds the port open: a serial port's size
  // lives only while someone has it open, and one set before was gone when
  // the shell opened it (measured: `stty size` had none).
  // The kernel's hostname is the \h of Alpine's prompt (`\h:\w\$ `), and
  // the guest has none: the prompt read "(none):/project#". The console's
  // prompt is guest/init's own `~% `, which no hostname changes.
  const loop = `echo $$ >${SHELL_SID}; exec </dev/ttyS1 >/dev/ttyS1 2>&1; stty sane -ixon rows ${rows} cols ${cols} 2>/dev/null; ` +
    "hostname machine 2>/dev/null; " +
    `while :; do chroot ${fsModule.MOUNTPOINT} /bin/sh -c "${inner}"; ` +
    `printf "\\r\\n[the shell ended; here is a new one]\\r\\n"; sleep 1; done`;
  // In the foreground, not with `&`: as its job's group leader setsid forks
  // and returns at once, and the shell starts with the signals a terminal's
  // should have. Started with `&` from a subshell it inherited SIGINT and
  // SIGQUIT ignored, which ash cannot undo, and Ctrl+C reached nothing
  // (measured on the guest's kernel).
  return `setsid sh -c '${loop}' >/dev/null 2>&1 </dev/null`;
}

/** Start the shell on the second port, once a boot; again after it is gone. */
function startShell() {
  if (shell.started || shell.starting || !state.booted || !state.shellPort || terminalMode() !== "shell") return shell.starting;
  shell.starting = (async () => {
    shellNotice();
    // A warm-up is stoppable; a compile or a sync is waited for.
    stopWarmup();
    await guestLock.run(async () => {
      shellNotice();
      if (!state.chrootReady) await ensureChroot();
      await ensureResolver();
      await installShellTools();
      const { rows, cols } = ensureShellView().size;
      const { ok, output } = await fsModule.rc(guestRun, shellSpawn(rows, cols));
      if (!ok) throw new Error(String(output).trim() || "the shell would not start");
    });
    shell.started = true;
  })().catch((err) => {
    log(`terminal: the shell did not start (${err.message}); the Console still runs commands`, "bad");
  }).finally(() => {
    shell.starting = null;
    shellNotice();
  });
  return shell.starting;
}

/**
 * A command typed into the Shell for the page's menus (editor.html's File
 * menu: "Install a Linux command…" and "Play LaTeX rain", sent as
 * "rrd-shell-run"): the machine started when it is off, the Shell chosen and
 * started, and the line sent as if typed, so its output, a question it asks
 * and Ctrl+C are the reader's, as with any command. It waits for the
 * shell's prompt and is not typed into a program that is running (vi, an
 * install still going): that is said instead. Text left at the prompt is
 * cleared first (Ctrl+U). A machine restored without the Shell's port runs
 * the command in the Console, unless it needs a terminal (a game).
 */
async function runInShell(command, { terminal = false } = {}) {
  if (!state.booted) {
    if (!state.branchSession && !state.machineStarting) {
      status("The machine is still starting; try again once it is up.", "warn");
      return false;
    }
    if (!(await needMachine("the terminal"))) return false;
  }
  if (state.shellPort === false) {
    if (terminal) {
      status(`${command} needs the Shell, and this machine was restored without its port: the Console cannot play it.`, "warn");
      return false;
    }
    $("termInput").value = command;
    $("termInput").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    return true;
  }
  if (terminalMode() !== "shell") $("termModeShell").click();
  await startShell();
  if (!shell.started) return false;
  const view = ensureShellView();
  const t0 = Date.now();
  while (!shellAtPrompt() && Date.now() - t0 < 8000) await new Promise((resolve) => setTimeout(resolve, 150));
  if (!shellAtPrompt()) {
    status("The Shell is busy with another command: finish it (or press Ctrl+C there), then try again.", "warn");
    view.focus();
    return false;
  }
  shell.watchUntil = Date.now() + 60000;
  shellCommandStarted();
  typeIntoShell(new TextEncoder().encode(`\x15${command}\r`));
  view.focus();
  return true;
}
document.addEventListener("rrd-shell-run", (event) => {
  const { command, terminal } = event.detail || {};
  if (typeof command === "string" && command) runInShell(command, { terminal: !!terminal }).catch(report);
});

/** The shell's port went with its machine. */
function shellGone(reason) {
  installEnded();
  const had = shell.started;
  shell.started = false;
  shell.starting = null;
  shell.hold.reset();
  shell.watchUntil = 0;
  clearTimeout(shell.refreshTimer);
  clearTimeout(shell.sizeTimer);
  state.shellPort = undefined;
  if (shell.view && had) shell.view.say(`[${reason}]`);
  if (document.getElementById("termMode")) applyTerminalMode();
  shellNotice();
}

/** The grid's new size, to the port (and so to the shell's programs). */
function sizeShell() {
  clearTimeout(shell.sizeTimer);
  shell.sizeTimer = setTimeout(() => {
    if (!shell.started || !state.booted || !shell.view) return;
    const { rows, cols } = shell.view.size;
    // One console command, between any others; it needs no lock. The port
    // is open (the shell's loop holds it), so stty sets its size, and
    // SIGWINCH has the shell's programs read it again.
    fsModule.rc(guestRun, `stty -F /dev/ttyS1 rows ${rows} cols ${cols} 2>/dev/null; ` +
      `s=$(cat ${SHELL_SID} 2>/dev/null) && [ -n "$s" ] && pkill -WINCH -s "$s"`).catch(() => {});
  }, 250);
}

/**
 * Output after an Enter: once it is quiet, the project is scanned for what
 * changed. Past the minute's watch, a command still running (an install of
 * minutes) is watched until its prompt is back, for what it wrote.
 */
function shellOutput() {
  commandOver();
  if (Date.now() > shell.watchUntil && !shell.mark) return;
  clearTimeout(shell.refreshTimer);
  shell.refreshTimer = setTimeout(refreshFromShell, 1500);
}

async function refreshFromShell() {
  if (!state.booted || !shell.started) return;
  // A compile or a sync scans when it is done; try again after it.
  if (guestLock.busy) { shell.refreshTimer = setTimeout(refreshFromShell, 3000); return; }
  try {
    await guestLock.run(async () => {
      const changes = await refreshFiles();
      const touched = changes.changed.length + changes.removed.length;
      if (touched) {
        log(`terminal: ${touched} project file${touched === 1 ? "" : "s"} changed`);
        scheduleSync();
      }
      await reconcileOpenFile(changes);
      // And what it wrote outside the project, which no scan sees. Asked at
      // every quiet moment of a command, each time from where the last left off.
      if (shell.mark) {
        shell.wrote += await terminalWrote(shell.mark, "the Shell", shell.wrote);
        shell.mark = diskCounts();
      }
      // Back at its prompt the command is over: a large write syncs now, and
      // the Shell's output is no longer watched for it.
      if (shellAtPrompt({ empty: true })) {
        if (state.installing && state.installing.where === "the Shell") installEnded();
        const wrote = shell.wrote;
        shell.mark = null;
        shell.wrote = 0;
        syncLargeWrite(wrote, "the Shell");
      }
    });
  } catch (err) {
    log("terminal: " + err.message, "warn");
  }
}

/** A command was sent to the Shell: what the disk had written by then. */
function shellCommandStarted() {
  shell.mark = diskCounts();
  shell.wrote = 0;
  state.terminalUsed = true;
}

/**
 * The Shell shows busybox's prompt, `machine:/project# `, with whatever was
 * typed after it; `empty`, with nothing after it. A command's end needs the
 * empty one: the trailing blank lines are trimmed, so a command that has
 * printed nothing yet leaves its own line, prompt and all, last -- and a
 * quiet `dd` read as finished at its first pause, its writes after that no
 * longer counted as the command's.
 */
function shellAtPrompt({ empty = false } = {}) {
  // The screen's own lines, not the drawn grid's text: those trail the bytes
  // by a frame, wait for the tab to be shown, and have no line breaks while
  // the Console is (the view not displayed), where the test was always false.
  const last = shell.view ? shell.view.screen.lastText() : "";
  return (empty ? /^[\w.-]+:\S*[#$]$/ : /^[\w.-]+:\S*[#$]( |$)/).test(last);
}

/**
 * The command sent is over once the empty prompt is on the screen in output
 * that came after it. Output alone is not proof: just after an Enter the
 * screen still shows the prompt it was typed at, its echo not yet back, and
 * a sync then took a pasted command for an idle prompt.
 */
function commandOver() {
  if (shell.submitted && shell.outputSeq > shell.submittedAt && shellAtPrompt({ empty: true })) shell.submitted = false;
}

/**
 * Hold the Shell still for a sync's read of the disk (src/guest/shellhold.js):
 * its session stopped when something runs in it; at an idle prompt only the
 * keys that would start a command wait, in the page, and the shell goes on
 * echoing and editing what is typed. Stopped whole, a Shell at its prompt
 * took no keys until the capture ended.
 */
async function pauseShell() {
  if (!shell.started || !state.booted) return false;
  // Idle only at its prompt: a command running nothing but the shell's own
  // builtins between programs (a `while` loop around a `sleep`) has no
  // process of its own to count most of the time, and the guest alone took
  // it for idle and left it running with /proc and /dev down. The guest's
  // count still catches what an idle prompt left running (a job with `&`).
  // Asked once the gate is closed, so no Enter can follow the answer.
  return shell.hold.pause({ running: () => { commandOver(); return shell.submitted; } });
}

/**
 * And let them go, the chroot's mounts first. The sync took /proc and /dev
 * down while the programs were stopped, and the mounts went back up only
 * after the CONT: a program woken in between (an apk mid-install) found
 * neither, and apk failed its writes with "No such file or directory".
 * Called as the sync lets the guest go, so the remount is one command ahead
 * of the CONT in the console's queue, not behind whoever takes the guest
 * next (a compile would have kept the Shell stopped to its end), and the
 * CONT in the same command (prepare()'s `after`): queued after the remount
 * answered, a compile's command could land between them, and the Shell
 * stayed stopped through it. The keys that waited go last, so a command
 * typed meanwhile finds the mounts too. The next sync's pauseShell() waits
 * for all of it (ShellHold).
 */
function resumeShell() {
  const remount = shell.started && state.booted && !state.chrootReady && state.chrootChecked
    ? (after) => alpineModule.prepare(guestRun, { after }).then(() => { state.chrootReady = true; })
    : null;
  return shell.hold.resume({ remount });
}

applyTerminalMode();

// Last, once every listener above is in place: a project named in the URL
// opens by itself.
openFromUrl();
