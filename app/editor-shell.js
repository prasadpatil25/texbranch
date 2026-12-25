// The chrome around tex.js on the Overleaf-shaped editor (app/editor.html).
//
// tex.js is the editor: it boots the machine, opens files, compiles, syncs
// and owns every element it looks up by id. This module adds what Overleaf
// puts around those: the menu bar, the icon rail, a layout switch, the
// editor's toolbar, and a screen over the panes while the project opens.
// It never reaches into tex.js's state. It reads the page (a button tex.js
// enabled, the file tree's open row, the status line), clicks tex.js's own
// buttons, and edits through the CodeMirror view tex.js made, found from its
// DOM: editor.html's import map hands this module the same CodeMirror
// instances, so EditorView.findFromDOM and the history commands work on it.
//
// What "booted" means here is what tex.js does at the end of a boot: it
// enables Close project (#switch). A boot that failed enables Open (#boot)
// again with the machine still not running.

import { EditorView, runScopeHandlers, keymap } from "@codemirror/view";
import { EditorSelection, Prec } from "@codemirror/state";
import { indentUnit } from "@codemirror/language";
import { undo, redo, toggleComment, selectAll } from "@codemirror/commands";
import { openSearchPanel, gotoLine } from "@codemirror/search";
import { toggleWrap } from "../src/tex/assist.js";
import { formatEdits } from "../src/tex/format.js";
import { insertion, INSERTIONS, HEADINGS, STYLES } from "../src/tex/insert.js";
import { titleOf, readAuth, relativeTime } from "../src/tex/projects.js";
import { loadSignin } from "../src/host/signin.js";
import { isBuildOutput } from "../src/tex/project.js";
import { isDocument } from "../src/tex/maindoc.js";
import { applyEdit, diagnosticCounts } from "../src/tex/editing.js";
import { initReview } from "./review.js";
import { visualEditor, isVisualFile } from "./visual.js";
import { initTools } from "./tools.js";
import {
  PROVIDERS, providerById, buildPrompt, askModel, parseFix, planEdits, FixError,
  readFixSettings, writeFixSettings, forgetFixKey, consented, consent
} from "../src/tex/fixer.js";
import { storageReport, keepStorage, clearBusytexCopy } from "../src/tex/busytex-cache.js";

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const branch = params.get("branch");

// This page opens a project; the list of them is where one is chosen.
if (!branch) location.replace("./projects.html");

// The projects page passes a title the user chose (src/tex/meta.js); the
// branch name read as words otherwise.
const title = params.get("title") || titleOf(branch || "");
$("projTitle").textContent = title;

// Share: tex.js holds the host this page signed in with, so it opens the
// dialog (app/share.js) when asked; the classic page has no button for it.
$("shareProject").addEventListener("click", () => {
  document.dispatchEvent(new CustomEvent("rrd-share", { detail: { title: $("projTitle").textContent || title } }));
});
$("projBranch").textContent = branch && branch !== title ? branch : "";
$("openingTitle").textContent = `Opening ${title}`;
document.title = `${title} - TeXBranch`;
$("pdfEmpty").hidden = true;

const booted = () => !$("switch").disabled;

// ------------------------------------------------------------------ menus

function closeMenus(except = null) {
  for (const m of document.querySelectorAll("[data-menu].open")) if (m !== except) m.classList.remove("open");
}

for (const menu of document.querySelectorAll("[data-menu]")) {
  const button = menu.querySelector(":scope > .menu-btn");
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    const open = !menu.classList.contains("open");
    closeMenus(menu);
    menu.classList.toggle("open", open);
    if (open) refreshChecks();
    if (open && menu.contains($("busytexStore"))) showStorage();
  });
  // Moving across the bar with a menu open opens the next, as menu bars do.
  button.addEventListener("mouseenter", () => {
    if (menu.closest(".menus") && document.querySelector(".menus [data-menu].open") && !menu.classList.contains("open")) {
      closeMenus(menu);
      menu.classList.add("open");
      refreshChecks();
    }
  });
  // A command chosen closes its menu; a checkbox or a select does not.
  menu.querySelector(".menu-pop").addEventListener("click", (event) => {
    if (event.target.closest("button, a")) closeMenus();
  });
}
document.addEventListener("click", (event) => {
  if (!event.target.closest("[data-menu]")) closeMenus();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeMenus();
});

// A menu entry that stands for a button tex.js owns: clicking it clicks that
// button, and it is enabled exactly when that button is.
for (const item of document.querySelectorAll("[data-proxy]")) {
  const target = $(item.dataset.proxy);
  const mirror = () => { item.disabled = target.disabled; };
  mirror();
  new MutationObserver(mirror).observe(target, { attributes: true, attributeFilter: ["disabled"] });
  item.addEventListener("click", () => target.click());
}

// ------------------------------------------------------------- visual mode

// Code or Visual (app/visual.js): the same source either way, Visual drawing
// headings, lists, emphasis, citations and figures in place with their
// markup hidden until the cursor reaches it. Overleaf's switch, kept in this
// browser. The extension is always in the editor and draws only while
// Visual is on and the open file is a LaTeX source; a change of either is
// an empty transaction, which the plugin reads.
const VISUAL_KEY = "editor.visual";
let visualOn = false;
try { visualOn = localStorage.getItem(VISUAL_KEY) === "1"; } catch { /* ignore */ }

// A figure's preview, asked of tex.js once per file ("rrd-figure"), which
// reads it as Download does; dropped when the file leaves the project, and
// asked again after a failure.
const figures = new Map();   // path -> Promise<string|null>
const figureVersions = new Map();   // path -> how often its preview was dropped: the drawn one is then old
function figure(path) {
  if (!figures.has(path)) {
    const asked = new Promise((resolve) => {
      let answered = false;
      document.dispatchEvent(new CustomEvent("rrd-figure", { detail: { path, reply: (answer) => { answered = true; resolve(answer); } } }));
      if (!answered) resolve(null);
    });
    figures.set(path, asked);
    asked.catch(() => { if (figures.get(path) === asked) figures.delete(path); });
  }
  return figures.get(path);
}
function dropFigures(old) {
  let gone = false;
  for (const [path, asked] of [...figures]) {
    if (!old(path)) continue;
    figures.delete(path);
    figureVersions.set(path, (figureVersions.get(path) || 0) + 1);
    gone = true;
    asked.then((url) => { if (url) URL.revokeObjectURL(url); }, () => {});
  }
  return gone;
}
// Replaced under its own name (an upload, another writer's version).
document.addEventListener("rrd-changed", (event) => {
  const changed = new Set(event.detail.paths);
  if (dropFigures((path) => changed.has(path))) refreshVisual();
});

function refreshVisual() {
  const view = editorView();
  if (view) view.dispatch({});
}

function setVisual(on) {
  visualOn = on;
  try { localStorage.setItem(VISUAL_KEY, on ? "1" : "0"); } catch { /* ignore */ }
  $("modeCode").setAttribute("aria-pressed", String(!on));
  $("modeVisual").setAttribute("aria-pressed", String(on));
  document.documentElement.dataset.editorMode = on ? "visual" : "code";
  refreshVisual();
}
$("modeCode").addEventListener("click", () => setVisual(false));
$("modeVisual").addEventListener("click", () => setVisual(true));

// ------------------------------------------------------------------ the editor

const mac = /Mac|iPhone|iPad/.test(navigator.platform);

function editorView() {
  const dom = $("editor").querySelector(".cm-editor");
  return dom ? EditorView.findFromDOM(dom) : null;
}

/** The view, when a text file is open in it and the machine is running. */
function activeView() {
  const view = editorView();
  if (!view || $("editor").hidden || !booted()) return null;
  return view;
}

/** A key the editor's own keymap binds (Ctrl+S saves), run as if pressed. */
function press(view, key, { shift = false } = {}) {
  const event = new KeyboardEvent("keydown", { key, ctrlKey: !mac, metaKey: mac, shiftKey: shift });
  return runScopeHandlers(view, event, "editor");
}

/** tex.js's own wrap for Ctrl+B and Ctrl+I, for any one-argument command. */
function wrap(view, command) {
  const st = view.state;
  if (st.readOnly) return;
  const slice = (a, b) => st.sliceDoc(a, b);
  view.dispatch(st.update(st.changeByRange((range) => {
    const answer = toggleWrap(slice, st.doc.length, range.from, range.to, command);
    return { changes: st.changes(answer.changes), range: EditorSelection.range(answer.anchor, answer.head) };
  }), { scrollIntoView: true, userEvent: "input" }));
}

function insert(view, kind) {
  const st = view.state;
  if (st.readOnly) return;
  const { from, to } = st.selection.main;
  const line = st.doc.lineAt(from);
  const lineStart = !st.sliceDoc(line.from, from).trim();
  const out = insertion(kind, st.sliceDoc(from, to), { lineStart });
  // A block insertion at the start of an indented line keeps the indent off
  // its first line: the text begins where the cursor is.
  view.dispatch({
    changes: { from, to, insert: out.text },
    selection: EditorSelection.range(from + out.from, from + out.to),
    scrollIntoView: true,
    userEvent: "input"
  });
}

const COMMANDS = {
  undo: (v) => undo(v),
  redo: (v) => redo(v),
  find: (v) => openSearchPanel(v),
  gotoLine: (v) => gotoLine(v),
  comment: (v) => toggleComment(v),
  selectAll: (v) => selectAll(v),
  save: (v) => press(v, "s"),
  format: (v) => formatView(v)
};

function runEditor(fn) {
  const view = activeView();
  if (!view) {
    flash(booted() ? "Open a text file first." : "The editor works once the project is open.");
    return;
  }
  fn(view);
  view.focus();
}

/** What an edit is told while the machine starts or stops (applyEdit()). */
const NO_EDITS = "The editor takes no edits while the machine starts or stops. Try again in a moment.";

function flash(text, kind = "warn") {
  const el = $("status");
  el.className = `status ${kind}`;
  el.textContent = text;
}

/**
 * Format document (src/tex/format.js): the whole file, or with a selection
 * the lines it touches, at the levels of the whole file, in the editor's
 * own indent unit. One transaction of the changed lines alone, so the
 * cursor stays where it was and one undo takes it all back.
 */
function formatView(view) {
  const { state } = view;
  const { from, to, empty } = state.selection.main;
  const fromLine = empty ? 1 : state.doc.lineAt(from).number;
  const toLine = empty ? state.doc.lines : state.doc.lineAt(to).number;
  const edits = formatEdits(state.doc.toString(), { indent: state.facet(indentUnit), fromLine, toLine });
  const what = empty ? "the file" : (fromLine === toLine ? "the line" : `lines ${fromLine}-${toLine}`);
  if (!edits.length) { flash(`Formatted: ${what} needed no change.`, "ok"); return; }
  if (!applyEdit(view, { changes: edits, userEvent: "input.format" })) { flash(NO_EDITS); return; }
  flash(`Formatted ${what}: ${edits.length} line${edits.length === 1 ? "" : "s"} changed.`, "ok");
}
// Shift+Alt+F, as in VS Code; ahead of the default keymap. Handed over now
// and again when tex.js says its editor is there ("rrd-editor-ready"):
// tex.js can still be loading at this point, and the key was lost.
const formatKeys = [Prec.high(keymap.of([{ key: "Shift-Alt-f", run: (v) => { formatView(v); return true; } }]))];
const handOverFormat = () => document.dispatchEvent(new CustomEvent("rrd-editor-extensions", { detail: { source: "format", extensions: formatKeys } }));
handOverFormat();
document.addEventListener("rrd-editor-ready", handOverFormat);

// The Insert and Format menus, from the lists their module keeps.
for (const [kind, label] of Object.entries(INSERTIONS)) {
  const b = document.createElement("button");
  b.dataset.insert = kind;
  b.textContent = label;
  $("insertMenu").append(b);
  if (kind === "cite") {
    const doi = document.createElement("button");
    doi.id = "doiCite";
    doi.title = "Fetch a publication's BibTeX entry by its DOI or arXiv number, add it to the bibliography and cite it here.";
    doi.textContent = "Citation from a DOI\u2026";
    $("insertMenu").append(doi);
  }
}
{
  const menu = $("formatMenu");
  const group = (text) => { const g = document.createElement("div"); g.className = "group"; g.textContent = text; menu.append(g); };
  group("Text");
  for (const [command, label] of Object.entries(STYLES)) {
    const b = document.createElement("button");
    b.dataset.style = command;
    b.innerHTML = `<span></span>${command === "textbf" ? '<span class="kbd">Ctrl+B</span>' : command === "textit" ? '<span class="kbd">Ctrl+I</span>' : ""}`;
    b.firstChild.textContent = label;
    menu.append(b);
  }
  menu.append(document.createElement("hr"));
  group("Heading");
  for (const [command, label] of Object.entries(HEADINGS)) {
    const b = document.createElement("button");
    b.dataset.style = command;
    b.textContent = label;
    menu.append(b);
  }
  menu.append(document.createElement("hr"));
  const format = document.createElement("button");
  format.dataset.cmd = "format";
  format.id = "formatDocument";
  format.title = "Indent by structure and trim trailing spaces; with a selection, its lines only. Verbatim blocks are left as they are.";
  format.innerHTML = '<span>Format document</span><span class="kbd">Shift+Alt+F</span>';
  menu.append(format);
}

document.addEventListener("click", (event) => {
  const el = event.target.closest("[data-cmd], [data-insert], [data-style]");
  if (!el || el.disabled) return;
  if (el.dataset.cmd) runEditor(COMMANDS[el.dataset.cmd]);
  else if (el.dataset.insert) runEditor((v) => insert(v, el.dataset.insert));
  else runEditor((v) => wrap(v, el.dataset.style));
});

// ------------------------------------------------------------- file tabs

// Every file opened stays a tab until closed, as in Overleaf; clicking one
// opens it again from where it was left (tex.js keeps each file's editor
// state: its undo history, cursor and scroll). The tabs are this page's
// alone: tex.js is told to open a file by path (its "rrd-open" event, for a
// file in a collapsed folder has no tree row to click) and says what files
// there are ("rrd-files"), so a deleted file's tab closes. Which tabs are
// open is kept per project in this browser.
//
// Which file is open, tex.js says two ways: the tree's highlighted row,
// drawn when the tree is, and the save line, which names the file the
// moment it opens: the bare name, or the name and "(unsaved)" or
// "(preview)", or "opening" before it. Whichever spoke last wins.

/** What tex.js's save line says of a file after its name. */
const SAID = / \((?:unsaved|preview|waiting for the machine…)\)$/;
const TABS_KEY = `editor.tabs:${params.get("repo") || ""}:${params.get("branch") || ""}`;
let openPath = "";
let tabs = [];
let files = null;
try {
  const kept = JSON.parse(localStorage.getItem(TABS_KEY) || "[]");
  if (Array.isArray(kept)) tabs = kept.filter((path) => typeof path === "string").slice(0, 30);
} catch { /* none kept */ }

function keepTabs() {
  try { localStorage.setItem(TABS_KEY, JSON.stringify(tabs)); } catch { /* ignore */ }
}
const known = (path) => (files ? files.has(path) : false) ||
  !!$("filetree").querySelector(`.tree-file[data-path="${CSS.escape(path)}"]`);

function openTab(path) {
  if (path && path !== openPath) document.dispatchEvent(new CustomEvent("rrd-open", { detail: { path } }));
}

function closeTab(path) {
  const at = tabs.indexOf(path);
  if (at < 0 || tabs.length < 2) return;
  tabs.splice(at, 1);
  keepTabs();
  // The open file's tab closed: its right-hand neighbour opens, else its left.
  if (path === openPath) openTab(tabs[Math.min(at, tabs.length - 1)]);
  renderTabs();
}

let tabsDrawn = null;
function renderTabs() {
  const strip = $("fileTabs");
  const unsaved = /\(unsaved\)$/.test($("savestate").textContent);
  const main = $("mainDoc").value;
  const shown = tabs.length ? tabs : [""];
  // The save line repeating the tab says nothing; its other words stay.
  // Gone, not invisible: hidden by visibility it kept its width, a gap as
  // wide as the file's name between the cursor and the compile setup.
  $("savestate").style.display = $("savestate").textContent === openPath ? "none" : "";
  // The save line changes with every keystroke and every save. Drawn again
  // each time, the strip scrolled back to the open tab under the reader, and
  // a tab replaced between a press and its release lost the click.
  const drawing = JSON.stringify([shown, openPath, main, unsaved]);
  if (drawing === tabsDrawn) return;
  tabsDrawn = drawing;
  strip.replaceChildren(...shown.map((path) => {
    const tab = document.createElement("span");
    const on = path === openPath;
    tab.className = "filetab" + (on ? " on" : "") + (path && path === main ? " main" : "");
    tab.dataset.path = path;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-selected", String(on));
    tab.title = path ? path + (path === main ? " (the main document: Compile builds it)" : "") : "";
    const name = document.createElement("button");
    name.type = "button";
    name.className = "name";
    name.textContent = path ? path.split("/").pop() : "No file open";
    if (on) name.id = "fileTabName";
    name.addEventListener("click", () => openTab(path));
    tab.append(name);
    if (on && unsaved) {
      const dot = document.createElement("span");
      dot.className = "dot";
      dot.title = "Unsaved edits";
      tab.append(dot);
    }
    if (path && tabs.length > 1) {
      const close = document.createElement("button");
      close.type = "button";
      close.className = "close";
      close.title = `Close ${path}`;
      close.setAttribute("aria-label", close.title);
      close.textContent = "×";
      close.addEventListener("click", (event) => { event.stopPropagation(); closeTab(path); });
      tab.append(close);
    }
    // A middle click closes, as in a browser's tabs.
    tab.addEventListener("auxclick", (event) => { if (event.button === 1 && path) { event.preventDefault(); closeTab(path); } });
    return tab;
  }));
  strip.querySelector(".filetab.on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

/** Review (app/review.js), made below once the log view it shares the pane with is. */
let review = null;

/** The open file changed: its tab, after the one it was opened from. */
function fileOpened(path) {
  review?.fileOpened();
  if (!path || path === openPath) { renderTabs(); return; }
  const from = tabs.indexOf(openPath);
  openPath = path;
  refreshVisual();
  if (!tabs.includes(path)) {
    tabs.splice(from < 0 ? tabs.length : from + 1, 0, path);
    keepTabs();
  }
  renderTabs();
  followMain(path);
}

function fromTree() {
  // Build outputs (.aux, .log and the rest, isBuildOutput()) are marked, so
  // the View menu can keep them out of the tree as Overleaf does.
  for (const file of $("filetree").querySelectorAll(".tree-file[data-path]")) {
    file.parentElement.classList.toggle("build", isBuildOutput(file.dataset.path));
  }
  const on = $("filetree").querySelector(".tree-file.on");
  if (on) fileOpened(on.dataset.path); else renderTabs();
}
function fromSaveLine() {
  const named = $("savestate").textContent.replace(/^opening /, "").replace(SAID, "");
  if (named && known(named)) fileOpened(named); else renderTabs();
}
document.addEventListener("rrd-files", (event) => {
  files = new Set(event.detail.files);
  if (dropFigures((path) => !files.has(path)) || visualOn) refreshVisual();
  // A file gone (deleted, renamed, removed on the branch) takes its tab.
  const kept = tabs.filter((path) => files.has(path));
  if (kept.length !== tabs.length) { tabs = kept; keepTabs(); }
  renderTabs();
});
new MutationObserver(fromTree).observe($("filetree"), { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] });
new MutationObserver(fromSaveLine).observe($("savestate"), { childList: true, characterData: true, subtree: true });
// The main document's tab is marked: whichever way the menu changes.
new MutationObserver(renderTabs).observe($("mainDoc"), { childList: true, subtree: true, attributes: true });
$("mainDoc").addEventListener("change", renderTabs);

// The main document follows the open tab, when that tab is a document of its
// own (a .tex at the project's root that has \documentclass): a chapter, a
// .bib or a .sty open keeps the last one, which is what a chapter is
// compiled through. Unticked in the Compile menu, the main document stays
// put. The choice is this browser's.
const FOLLOW_KEY = "editor.mainFollowsTab";
try { $("mainFollows").checked = localStorage.getItem(FOLLOW_KEY) !== "0"; } catch { /* ignore */ }
$("mainFollows").addEventListener("change", () => {
  try { localStorage.setItem(FOLLOW_KEY, $("mainFollows").checked ? "1" : "0"); } catch { /* ignore */ }
  if ($("mainFollows").checked) followMain(openPath);
});
function followMain(path) {
  if (!$("mainFollows").checked || !path || path.includes("/") || !/\.tex$/i.test(path)) return;
  const select = $("mainDoc");
  if (select.disabled || select.value === path || ![...select.options].some((o) => o.value === path)) return;
  // The editor shows the file by the time the save line names it.
  const view = editorView();
  if (!view || !isDocument(view.state.doc.toString())) return;
  select.value = path;
  select.dispatchEvent(new Event("change"));
}

// ------------------------------------------------------------------ layout

const LAYOUT_KEY = "editor.layout";
let layout = "split";
try { layout = ["split", "editor", "pdf"].includes(localStorage.getItem(LAYOUT_KEY)) ? localStorage.getItem(LAYOUT_KEY) : "split"; } catch { /* ignore */ }

function applyLayout() {
  const main = document.querySelector("main");
  main.classList.toggle("only-editor", layout === "editor");
  main.classList.toggle("only-pdf", layout === "pdf");
  try { localStorage.setItem(LAYOUT_KEY, layout); } catch { /* ignore */ }
  refreshChecks();
}

for (const b of document.querySelectorAll("[data-layout]")) {
  b.addEventListener("click", () => {
    layout = b.dataset.layout;
    applyLayout();
    // One pane at a time below 820px: the layout chosen is the pane shown.
    if (NARROW.matches) setPane(layout === "pdf" ? "pdf" : "editor");
  });
}

// ------------------------------------------------------------------ narrow windows and phones
// Below 820px (editor.html's rules) one pane fills the window, the file
// tree, the editor or the PDF, chosen from the bar along the bottom
// (#paneBar) and kept on main as data-pane; wider, data-pane changes
// nothing. A file chosen in the tree opens in the editor. The rail's error
// badge has no room there, so the PDF tab carries the count, and a dot when
// a compile wrote a PDF that has not been looked at.
const NARROW = window.matchMedia("(max-width: 820px)");
const PANE_KEY = "editor.pane";
let pane = "editor";
let unseenPdf = false;
let paneErrors = 0;
try { if (["files", "editor", "pdf"].includes(sessionStorage.getItem(PANE_KEY))) pane = sessionStorage.getItem(PANE_KEY); } catch { /* ignore */ }

function showPaneBadge() {
  const badge = $("paneBadge");
  badge.hidden = !paneErrors && !unseenPdf;
  badge.classList.toggle("new", !paneErrors && unseenPdf);
  badge.textContent = paneErrors ? String(paneErrors) : "";
  const pdf = document.querySelector('#paneBar [data-pane="pdf"]');
  pdf.setAttribute("aria-label", "PDF" + (paneErrors ? `, ${paneErrors} error${paneErrors > 1 ? "s" : ""}` : unseenPdf ? ", a new PDF" : ""));
}

function setPane(next) {
  pane = next;
  document.querySelector("main").dataset.pane = pane;
  for (const b of document.querySelectorAll("#paneBar [data-pane]")) b.setAttribute("aria-pressed", String(b.dataset.pane === pane));
  // A collapsed tree shows nothing: in a window this narrow, collapsing it
  // means nothing, so the Files pane opens it.
  if (pane === "files" && NARROW.matches && $("sidebar").classList.contains("collapsed")) $("sidebarToggle").click();
  // Nor would a folded tree section (applyFolds()).
  if (pane === "files" && NARROW.matches && $("sidebar").classList.contains("tree-folded")) toggleFold("tree", true);
  if (pane === "pdf") { unseenPdf = false; showPaneBadge(); }
  try { sessionStorage.setItem(PANE_KEY, pane); } catch { /* ignore */ }
}
for (const b of document.querySelectorAll("#paneBar [data-pane]")) b.addEventListener("click", () => setPane(b.dataset.pane));
$("filetree").addEventListener("click", (event) => {
  if (!NARROW.matches || pane !== "files") return;
  if (event.target.closest(".tree-file") && !event.target.closest(".acts")) setTimeout(() => setPane("editor"), 0);
});
document.addEventListener("rrd-diagnostics", (event) => {
  const { items = [], pdf = true, fresh = false } = event.detail || {};
  paneErrors = items.filter((i) => i.severity === "error").length;
  if (fresh && pdf && NARROW.matches && pane !== "pdf") unseenPdf = true;
  showPaneBadge();
});
setPane(pane);
showPaneBadge();
const BUILD_KEY = "editor.showBuild";
let showBuild = false;
try { showBuild = localStorage.getItem(BUILD_KEY) === "1"; } catch { /* ignore */ }
function applyBuild() {
  $("filetree").classList.toggle("hide-build", !showBuild);
  try { localStorage.setItem(BUILD_KEY, showBuild ? "1" : ""); } catch { /* ignore */ }
  refreshChecks();
}
for (const b of document.querySelectorAll("[data-view]")) {
  b.addEventListener("click", () => {
    if (b.dataset.view === "build") { showBuild = !showBuild; applyBuild(); return; }
    $(b.dataset.view === "files" ? "sidebarToggle" : "panelToggle").click();
  });
}
for (const b of document.querySelectorAll("[data-panel]")) {
  b.addEventListener("click", () => document.querySelector(`#panel .tab[data-pane="${b.dataset.panel}"]`).click());
}

const filesShown = () => !$("sidebar").classList.contains("collapsed");
const panelShown = () => !$("panel").classList.contains("collapsed");
const activeTab = () => document.querySelector("#panel .tab.active")?.dataset.pane;

// The rail: the file tree, and one button per tab of the bottom panel, each
// showing its tab or, when it is the one showing, folding the panel away.
for (const b of document.querySelectorAll("[data-rail]")) {
  b.addEventListener("click", () => {
    const which = b.dataset.rail;
    if (which === "files") $("sidebarToggle").click();
    else if (panelShown() && activeTab() === which) $("panelToggle").click();
    else document.querySelector(`#panel .tab[data-pane="${which}"]`).click();
    refreshChecks();
  });
}

function refreshChecks() {
  for (const b of document.querySelectorAll("[data-layout]")) b.querySelector(".check").textContent = b.dataset.layout === layout ? "✓" : "";
  for (const b of document.querySelectorAll("[data-view]")) {
    const on = b.dataset.view === "files" ? filesShown() : b.dataset.view === "build" ? showBuild : panelShown();
    b.querySelector(".check").textContent = on ? "✓" : "";
  }
  for (const b of document.querySelectorAll("[data-rail]")) {
    const which = b.dataset.rail;
    b.classList.toggle("on", which === "files" ? filesShown() : panelShown() && activeTab() === which);
  }
}
new MutationObserver(refreshChecks).observe($("sidebar"), { attributes: true, attributeFilter: ["class"] });
new MutationObserver(refreshChecks).observe($("panel"), { subtree: true, attributes: true, attributeFilter: ["class"] });
applyLayout();
applyBuild();

// The compile's error count on the rail's log button.
new MutationObserver(() => {
  const n = $("diagnostics").querySelectorAll(".d.error").length;
  $("errBadge").hidden = n === 0;
  $("errBadge").textContent = n > 99 ? "99+" : String(n);
}).observe($("diagnostics"), { childList: true, subtree: true });

// ------------------------------------------------------------------ the log view
// Overleaf's shape: a button beside Compile, its badge the error count (the
// warning count when there are none), turns the PDF pane into the last
// compile's messages -- All, Errors, Warnings, Info, one card each, a jump to
// the source line, the hint under an error -- and back. tex.js publishes the
// list ("rrd-diagnostics", listDiagnostics() in src/tex/editing.js) and
// answers the jump ("rrd-goto"); the classic page keeps its strip instead.
const logs = { items: [], level: "all", auto: false, main: null };
const logsOpen = () => !$("logsView").hidden;
function setLogs(open, { auto = false } = {}) {
  if (open) review?.close();
  $("logsView").hidden = !open;
  $("pdfpane").classList.toggle("logs-open", open);
  $("logsBtn").setAttribute("aria-pressed", String(open));
  // Opened by a failed compile rather than by a click: the next compile
  // that writes a PDF shows it again.
  logs.auto = open && auto;
  if (open) $("logsList").focus({ preventScroll: true });
}
$("logsList").tabIndex = -1;
$("logsBtn").addEventListener("click", () => setLogs(!logsOpen()));
$("logsBack").addEventListener("click", () => setLogs(false));
$("logsView").addEventListener("keydown", (event) => {
  if (event.key === "Escape") { event.preventDefault(); setLogs(false); }
});
// The whole transcript: tex.js opens it from the status line.
$("logsRaw").addEventListener("click", () => $("compilestate").click());
for (const tab of $("logsView").querySelectorAll(".logs-tabs button")) {
  tab.addEventListener("click", () => { logs.level = tab.dataset.level; renderLogs(); });
}

const GO_ICON = '<svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg>';

function logCard(item) {
  const card = document.createElement("div");
  card.className = `log-card ${item.severity}`;
  const msg = document.createElement("div");
  msg.className = "msg";
  msg.textContent = item.message;
  if (item.count > 1) {
    const count = document.createElement("span");
    count.className = "count";
    count.textContent = `×${item.count}`;
    count.title = `${item.count} in a row at this place`;
    msg.append(count);
  }
  const where = document.createElement("div");
  where.className = "where";
  where.textContent = [item.file, item.line ? `line ${item.line}` : null].filter(Boolean).join(", ") || "the compile";
  // The lines TeX wrote for this entry (`excerpt`, log.js parse()), behind
  // a chevron; the message and its place open them too, as in Overleaf.
  if (item.excerpt) {
    const chev = document.createElement("button");
    chev.type = "button";
    chev.className = "icon chev";
    chev.setAttribute("aria-expanded", "false");
    chev.title = "Show the lines of the log for this entry";
    chev.setAttribute("aria-label", chev.title);
    chev.innerHTML = '<svg class="i" viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg>';
    const raw = document.createElement("pre");
    raw.className = "raw";
    raw.hidden = true;
    raw.textContent = item.excerpt;
    const toggle = () => {
      const open = raw.hidden;
      raw.hidden = !open;
      chev.setAttribute("aria-expanded", String(open));
      card.classList.toggle("open", open);
    };
    chev.addEventListener("click", toggle);
    msg.addEventListener("click", toggle);
    where.addEventListener("click", toggle);
    msg.classList.add("toggles");
    where.classList.add("toggles");
    card.append(chev, msg, where, raw);
  } else {
    card.append(msg, where);
  }
  if (item.file || item.line) {
    const go = document.createElement("button");
    go.type = "button";
    go.className = "icon go";
    go.title = "Go to this place in the source";
    go.setAttribute("aria-label", go.title);
    go.innerHTML = GO_ICON;
    go.addEventListener("click", () => {
      document.dispatchEvent(new CustomEvent("rrd-goto", { detail: { file: item.file, line: item.line } }));
    });
    card.append(go);
  }
  if (item.hint) {
    const hint = document.createElement("div");
    hint.className = "hint";
    hint.textContent = item.hint;
    if (item.add) {
      const code = document.createElement("code");
      code.textContent = item.add;
      const add = document.createElement("button");
      add.type = "button";
      add.textContent = "Add to preamble";
      add.title = "Put this line into the main document's preamble";
      add.addEventListener("click", () => {
        add.disabled = true;
        document.dispatchEvent(new CustomEvent("rrd-add-preamble", { detail: { line: item.add, reply: (added) => {
          added.then((said) => { add.textContent = said; },
            (err) => { add.disabled = false; flash(`Not added: ${err.message}.`, "bad"); });
        } } }));
      });
      hint.append(" ", code, " ", add);
    }
    card.append(hint);
  }
  if (item.severity === "error" && fixTarget(item) && readFixSettings().provider !== "off") card.append(fixArea(item));
  return card;
}

function renderLogs() {
  const counts = diagnosticCounts(logs.items);
  for (const tab of $("logsView").querySelectorAll(".logs-tabs button")) {
    const n = counts[tab.dataset.level] || 0;
    const span = tab.querySelector("span");
    span.textContent = String(n);
    span.classList.toggle("some", n > 0);
    tab.setAttribute("aria-selected", String(tab.dataset.level === logs.level));
  }
  const badge = $("logsBadge");
  const shown = counts.error || counts.warning;
  badge.hidden = !shown;
  badge.textContent = shown > 99 ? "99+" : String(shown);
  badge.classList.toggle("warning", !counts.error && counts.warning > 0);
  $("logsBtn").title = counts.error
    ? `Logs and problems: ${counts.error} error${counts.error > 1 ? "s" : ""}. Click again for the PDF.`
    : counts.warning
      ? `Logs and problems: ${counts.warning} warning${counts.warning > 1 ? "s" : ""}. Click again for the PDF.`
      : "Logs and problems: the last compile's errors, warnings and notes. Click again for the PDF.";
  const list = $("logsList");
  list.replaceChildren();
  const items = logs.level === "all" ? logs.items : logs.items.filter((i) => i.severity === logs.level);
  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "logs-empty";
    empty.textContent = !logs.items.length ? "No problems reported."
      : { error: "No errors.", warning: "No warnings.", info: "No overfull or underfull boxes." }[logs.level] || "Nothing here.";
    list.append(empty);
    return;
  }
  for (const item of items) list.append(logCard(item));
}

document.addEventListener("rrd-diagnostics", (event) => {
  const { items = [], pdf = true, fresh = false, job = null } = event.detail || {};
  logs.items = items;
  logs.main = job ? `${job}.tex` : logs.main;
  renderLogs();
  if (!fresh) return;
  // A compile that failed and left no PDF has nothing else to show; one that
  // wrote a PDF after such a failure shows it again, as Overleaf does.
  if (!pdf && items.some((i) => i.severity === "error")) setLogs(true, { auto: true });
  else if (pdf && logs.auto) setLogs(false);
});
renderLogs();

// ------------------------------------------------------------------ suggest fix
// An error's card asks the model chosen in the settings (src/tex/fixer.js):
// the file opens at the error, what will be sent is shown and asked about
// once per provider, and the answer is an explanation and a diff of lines
// that were sent, applied only on a click and only to lines that still read
// as the model says (one transaction: Ctrl+Z takes it back).

/** The project file an error's fix would edit: its own, or the main document when the log named none. */
function fixTarget(item) {
  const name = item.file ? String(item.file).replace(/\\/g, "/").replace(/^(\.\/)+/, "") : logs.main;
  return name && files && files.has(name) ? name : null;
}

const waitOpen = async (path, ms = 6000) => {
  for (const until = Date.now() + ms; Date.now() < until; await new Promise((r) => setTimeout(r, 100))) {
    if (openPath === path && editorView()) return true;
  }
  return false;
};

// Review: comments and suggested changes, in the PDF pane as the log view is.
initTools({ editorView, flash });
review = initReview({ editorView, openPath: () => openPath, waitOpen, onOpen: () => setLogs(false) });

// Visual mode's extension, handed over once the open file and the file list
// it reads are declared above, and again when tex.js says its editor is
// there ("rrd-editor-ready"): tex.js can still be loading at this point.
const visualExtensions = [visualEditor({
  active: () => visualOn && isVisualFile(openPath), files: () => files || [], from: () => openPath, preview: figure,
  version: (path) => figureVersions.get(path) || 0
})];
const handOverVisual = () => document.dispatchEvent(new CustomEvent("rrd-editor-extensions", { detail: { source: "visual", extensions: visualExtensions } }));
handOverVisual();
document.addEventListener("rrd-editor-ready", handOverVisual);
setVisual(visualOn);

/** The file at the error's line in the editor, and its lines. */
async function openForFix(item, target) {
  document.dispatchEvent(new CustomEvent("rrd-goto", { detail: { file: target, line: item.line } }));
  if (!await waitOpen(target)) throw new FixError(`${target} did not open in the editor`, { kind: "setup" });
  return editorView().state.doc.toString().split("\n");
}

function fixArea(item) {
  const area = document.createElement("div");
  area.className = "fix";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "fix-btn";
  button.textContent = "Suggest fix";
  const settings = readFixSettings();
  const provider = providerById(settings.provider);
  button.title = `Ask ${provider ? provider.name : "the chosen model"} how to fix this error`;
  const box = document.createElement("div");
  box.className = "fix-box";
  box.hidden = true;
  button.addEventListener("click", () => { suggestFix(item, button, box).catch((err) => showFixFailure(box, err)); });
  area.append(button, box);
  return area;
}

function showFixFailure(box, err) {
  box.hidden = false;
  box.className = "fix-box failed";
  box.replaceChildren();
  const said = document.createElement("div");
  said.textContent = err && err.name === "AbortError" ? "Stopped." : `Could not suggest a fix: ${err && err.message ? err.message : err}`;
  box.append(said);
  if (err && (err.kind === "setup" || err.kind === "key" || err.kind === "model")) {
    const open = document.createElement("button");
    open.type = "button";
    open.className = "link";
    open.textContent = "Change the model or the key";
    open.addEventListener("click", openAiDialog);
    box.append(open);
  }
}

// `previous`: the suggestions already shown for this error, for "Suggest a
// different fix" (the model is told them and asked for another).
async function suggestFix(item, button, box, previous = []) {
  const settings = readFixSettings();
  const provider = providerById(settings.provider);
  if (!provider) throw new FixError("no model is chosen in the settings", { kind: "setup" });
  const target = fixTarget(item);
  const lines = await openForFix(item, target);
  const prompt = buildPrompt({ error: item, file: target, lines, compiler: $("compiler").value,
                               files: files ? [...files] : [], previous });
  const shown = [prompt.window, prompt.preamble].filter(Boolean);
  box.hidden = false;
  box.className = "fix-box";
  // What leaves the page, said before it does, once per provider.
  if (!consented(provider.id)) {
    const sent = await new Promise((resolve) => {
      box.replaceChildren();
      const what = document.createElement("div");
      what.textContent = `This sends to ${provider.name}: the error and the lines TeX wrote for it, ` +
        `lines ${prompt.window.from}-${prompt.window.to} of ${target}` +
        (prompt.preamble ? `, its preamble (lines ${prompt.preamble.from}-${prompt.preamble.to})` : "") +
        (prompt.files ? `, and the names of the project's ${prompt.files === 1 ? "file" : `${prompt.files} files`} (not their contents)` : "") +
        (previous.length ? `, with the ${previous.length === 1 ? "suggestion" : `${previous.length} suggestions`} already shown` : "") +
        (provider.kind === "chrome" ? ". Chrome's model runs on this computer; nothing leaves it." : ", with your key.");
      const acts = document.createElement("div");
      acts.className = "acts";
      const send = Object.assign(document.createElement("button"), { type: "button", className: "primary", textContent: "Send" });
      const cancel = Object.assign(document.createElement("button"), { type: "button", textContent: "Cancel" });
      const always = document.createElement("label");
      const tick = Object.assign(document.createElement("input"), { type: "checkbox" });
      always.append(tick, ` Don't ask again for ${provider.name}`);
      send.addEventListener("click", () => { if (tick.checked) consent(provider.id); resolve(true); });
      cancel.addEventListener("click", () => resolve(false));
      acts.append(send, cancel, always);
      box.append(what, acts);
    });
    if (!sent) { box.hidden = true; box.replaceChildren(); return; }
  }

  const controller = new AbortController();
  box.replaceChildren();
  const status = document.createElement("div");
  status.textContent = `Asking ${provider.name}…`;
  const stop = Object.assign(document.createElement("button"), { type: "button", textContent: "Stop" });
  stop.addEventListener("click", () => controller.abort());
  const acts = document.createElement("div");
  acts.className = "acts";
  acts.append(stop);
  box.append(status, acts);
  button.disabled = true;
  let text;
  try {
    text = await askModel(settings, prompt, {
      signal: controller.signal,
      onProgress: (e) => {
        if (e.type === "download") status.textContent = `Chrome is downloading its model, once: ${Math.round((e.loaded || 0) * 100)}%`;
      }
    });
  } finally {
    button.disabled = false;
  }
  const answer = parseFix(text);
  showFix(item, target, answer, shown, box, provider, { button, previous });
}

function showFix(item, target, answer, shown, box, provider, { button, previous = [] } = {}) {
  box.replaceChildren();
  box.className = "fix-box";
  const said = document.createElement("div");
  said.textContent = answer.explanation || "The model gave no explanation.";
  box.append(said);
  // Another try, told what was already suggested (Overleaf has the same).
  const different = Object.assign(document.createElement("button"), {
    type: "button", className: "different", textContent: "Suggest a different fix",
    title: `Ask ${provider.name} again, telling it what it already suggested`
  });
  different.addEventListener("click", () => {
    suggestFix(item, button, box, [...previous, answer]).catch((err) => showFixFailure(box, err));
  });
  if (!answer.edits.length) {
    const none = document.createElement("div");
    none.className = "fix-note";
    none.textContent = `${provider.name} proposes no edit to these lines.`;
    const acts = document.createElement("div");
    acts.className = "acts";
    acts.append(different);
    box.append(none, acts);
    return;
  }
  const diff = document.createElement("div");
  diff.className = "fix-diff";
  for (const edit of answer.edits) {
    const ln = Object.assign(document.createElement("div"), { className: "ln", textContent: `${target}, line ${edit.line}` });
    const del = Object.assign(document.createElement("div"), { className: "del", textContent: `- ${edit.old}` });
    const ins = Object.assign(document.createElement("div"), { className: "ins", textContent: edit.new.split("\n").map((l) => `+ ${l}`).join("\n") });
    diff.append(ln, del, ins);
  }
  const acts = document.createElement("div");
  acts.className = "acts";
  const apply = Object.assign(document.createElement("button"), { type: "button", className: "primary", textContent: "Apply" });
  const note = Object.assign(document.createElement("div"), { className: "fix-note" });
  apply.addEventListener("click", async () => {
    apply.disabled = true;
    try {
      const lines = await openForFix(item, target);
      const { ok, refused } = planEdits(lines, answer.edits, shown);
      if (ok.length) {
        const view = editorView();
        const doc = view.state.doc;
        if (!applyEdit(view, { changes: ok.map((e) => ({ from: doc.line(e.line).from, to: doc.line(e.line).to, insert: e.new })), userEvent: "input.fix" })) {
          throw new Error(NO_EDITS);
        }
        view.focus();
      }
      note.textContent = (ok.length ? `Applied ${ok.length === 1 ? "the edit" : `${ok.length} edits`}; Ctrl+Z takes ${ok.length === 1 ? "it" : "them"} back. Compile to check.` : "Nothing applied.") +
        refused.map((r) => ` Line ${r.line} was left: ${r.reason}.`).join("");
    } catch (err) {
      note.textContent = `Not applied: ${err && err.message ? err.message : err}`;
      apply.disabled = false;
    }
  });
  acts.append(apply, different);
  box.append(diff, acts, note);
}

// The settings' dialog: which model, its key, and whether to remember it.
const aiProviderSelect = $("aiProvider");
aiProviderSelect.replaceChildren(
  Object.assign(document.createElement("option"), { value: "off", textContent: "Off" }),
  ...PROVIDERS.map((p) => Object.assign(document.createElement("option"), { value: p.id, textContent: p.name }))
);
const AI_NOTES = {
  chrome: "Free and private: Chrome downloads its model (Gemini Nano) the first time, which needs Chrome 148 or later on a desktop, a capable computer and about 22 GB free on disk. Nothing you send leaves this computer.",
  openrouter: "A free OpenRouter account's key reaches the models whose id ends in :free (about 50 requests a day).",
  gemini: "A key from Google AI Studio has a free tier; its limits show there.",
  custom: "An endpoint that speaks OpenAI's chat format. A local Ollama needs OLLAMA_ORIGINS to include this site's address; LM Studio has a setting to allow other origins."
};
function showAiFields() {
  const p = providerById(aiProviderSelect.value);
  $("aiBaseRow").hidden = !p || p.id !== "custom";
  $("aiModelRow").hidden = !p || p.kind === "chrome";
  $("aiKeyRow").hidden = !p || !p.key;
  $("aiRememberRow").hidden = !p || !p.key;
  $("aiKeyNote").hidden = !p || !p.key;
  $("aiForget").hidden = !p || !p.key;
  $("aiModel").placeholder = !p ? "" : p.id === "openrouter" ? "an id ending in :free, or any other"
    : p.id === "custom" ? "the model's name there, e.g. llama3.1" : `the model's id, as ${p.name} lists it`;
  $("aiProviderNote").textContent = p ? (AI_NOTES[p.id] || `Your key from ${p.name}: you pay ${p.name} for what it answers.`) : "";
}
aiProviderSelect.addEventListener("change", showAiFields);
function describeAi() {
  const s = readFixSettings();
  const p = providerById(s.provider);
  $("aiLine").textContent = !p ? "Off: choose a model to ask about errors."
    : p.kind === "chrome" ? "Asks Chrome's built-in model, on this computer."
    : `Asks ${p.name}${s.model ? ` (${s.model})` : ""}${p.key === true && !s.key ? ", once it has a key" : ""}.`;
}
function openAiDialog() {
  const s = readFixSettings();
  aiProviderSelect.value = s.provider;
  $("aiModel").value = s.model;
  $("aiBaseUrl").value = s.baseUrl;
  $("aiKey").value = s.key;
  $("aiRemember").checked = s.remember;
  showAiFields();
  // A dialog keeps its last answer: Esc after an earlier Save would save again.
  $("aiDialog").returnValue = "";
  $("aiDialog").showModal();
}
$("aiSettingsBtn").addEventListener("click", openAiDialog);
$("aiForget").addEventListener("click", () => { forgetFixKey(); $("aiKey").value = ""; describeAi(); });
$("aiDialog").addEventListener("close", () => {
  if ($("aiDialog").returnValue !== "save") return;
  try {
    writeFixSettings({ provider: aiProviderSelect.value, model: $("aiModel").value.trim(), baseUrl: $("aiBaseUrl").value.trim(),
                       key: $("aiKey").value.trim(), remember: $("aiRemember").checked });
  } catch { /* storage refused: the choice lasts this page */ }
  describeAi();
  renderLogs();
});
describeAi();

// "Compile to see the PDF" until there is one to see.
const showPdfHint = () => { $("pdfEmpty").hidden = !booted() || $("pdfpages").childElementCount > 0; };
new MutationObserver(showPdfHint).observe($("pdfpages"), { childList: true });

// The status line keeps its whole text as a tooltip; the bar shows the start.
new MutationObserver(() => { $("status").title = $("status").textContent; })
  .observe($("status"), { childList: true, characterData: true, subtree: true });

// ------------------------------------------------------------------ opening the project

const opening = $("opening");
let bootStarted = $("boot").disabled;

function failed(message) {
  // Back over the editor if the glance (below) had put it away.
  opening.hidden = false;
  opening.classList.remove("done");
  opening.classList.add("failed");
  $("openingStep").textContent = "The project did not open.";
  $("openingError").hidden = !message;
  $("openingError").textContent = message || "";
  if (signedOut) { signedOutCard(); return; }
  $("conn").hidden = false;
  $("useToken").hidden = true;
  $("token").value ? $("boot").focus() : $("token").focus();
}

// The sign-in is over (tex.js signedOutNow(), "rrd-signed-out"): the card
// says so and offers signing in again, which comes back to this project.
// It showed the token form with the dead token in it, whose Connect and
// Open failed the same way again. Once the project is open, tex.js's bar
// above the editor says it instead.
let signedOut = null;   // { message, go }: tex.js's message, and its way to the sign-in
function signedOutCard() {
  opening.classList.add("failed");
  $("openingStep").textContent = "The project did not open.";
  $("openingError").hidden = false;
  $("openingError").textContent = signedOut.message;
  $("conn").hidden = true;
  $("signinGithub").hidden = true;
  $("useToken").hidden = true;
  $("signinAgain").hidden = false;
  $("signinAgain").focus();
}
$("signinAgain").addEventListener("click", () => { if (signedOut) signedOut.go(); });
document.addEventListener("rrd-signed-out", (event) => {
  signedOut = { message: event.detail.message, go: event.detail.go };
  if (!opening.hidden && !opening.classList.contains("done")) signedOutCard();
});

function opened() {
  opening.classList.add("done");
  setTimeout(() => { opening.hidden = true; }, 300);
  showPdfHint();
  refreshChecks();
}

// The step the opening is on, in plain words: the console's own lines say
// "restored 13 chunks" and "disk mounted", which mean nothing to a writer
// (the boot log button is there for whoever wants them).
const STEPS = [
  [/without its machine|project files? from the branch/, "Reading the project's files"],
  [/^booting a |restoring|restored \d+ chunks|of the image ahead|saved machine|shell is up/, "Starting the machine"],
  [/disk mounted|pulled from the branch|project: /, "Bringing the files onto the machine"],
  [/held by|takes it over|lease/, "Checking who else has it open"],
  [/booted in/, "Ready"]
];
new MutationObserver(() => {
  if (opening.hidden || opening.classList.contains("failed")) return;
  const last = $("log").lastElementChild;
  const step = last && STEPS.find(([pattern]) => pattern.test(last.textContent));
  if (step) $("openingStep").textContent = `${step[1]}...`;
}).observe($("log"), { childList: true });

// The machine's dot in the rail: what it is, and the terminal, where it starts.
const MACHINE = {
  off: "The machine is off: this project edits and compiles without it. The terminal starts it.",
  starting: "The machine is starting.",
  on: "The machine is running: the terminal, its compiler and chktex are there. With the tab or GitHub compiling, the terminal stops it."
};
function showMachine() {
  const value = document.documentElement.dataset.machine;
  $("machineDot").title = MACHINE[value] || "The machine";
  $("machineDot").hidden = !value;
}
new MutationObserver(showMachine).observe(document.documentElement, { attributes: true, attributeFilter: ["data-machine"] });
showMachine();
$("machineDot").addEventListener("click", () => {
  if (!(panelShown() && activeTab() === "term")) document.querySelector('[data-rail="term"]').click();
});

// ------------------------------------------------------------------ the sidebar's sections
// The file tree and the file outline fold as VS Code's sections do: a
// chevron on each header folds the section to its header, the other takes
// the height, and with both open a grip between them shares it (the
// outline's height, else its 40% at most). Kept in this browser. The
// rail's button that hides the whole sidebar (tex.js's #sidebarToggle) is
// apart from this.
const FOLDS_KEY = "editor.sidebarFolds";
function readFolds() {
  try { return JSON.parse(localStorage.getItem(FOLDS_KEY) || "{}") || {}; } catch { return {}; }
}
function writeFolds(folds) {
  try { localStorage.setItem(FOLDS_KEY, JSON.stringify(folds)); } catch { /* lasts the page */ }
}
function applyFolds() {
  const folds = readFolds();
  $("sidebar").classList.toggle("tree-folded", !!folds.tree);
  $("sidebar").classList.toggle("outline-folded", !!folds.outline);
  $("treeFold").setAttribute("aria-expanded", String(!folds.tree));
  $("outlineFold").setAttribute("aria-expanded", String(!folds.outline));
  $("treeFold").title = folds.tree ? "Show the file tree" : "Fold the file tree";
  $("outlineFold").title = folds.outline ? "Show the file outline" : "Fold the file outline";
  const pane = $("outlinePane");
  const height = Number(folds.outlineHeight);
  pane.style.height = height > 0 ? `${height}px` : "";
  pane.style.maxHeight = height > 0 ? "none" : "";
}
function toggleFold(which, open = null) {
  const folds = readFolds();
  folds[which] = open === null ? !folds[which] : !open;
  writeFolds(folds);
  applyFolds();
}
$("treeFold").addEventListener("click", () => toggleFold("tree"));
$("outlineFold").addEventListener("click", () => toggleFold("outline"));
applyFolds();
{
  const grip = $("outlineGrip");
  grip.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    grip.setPointerCapture(event.pointerId);
    grip.classList.add("dragging");
    const move = (e) => {
      const box = $("sidebar").getBoundingClientRect();
      const head = $("sidebar").querySelector(".head").getBoundingClientRect().height;
      // At least the outline's header and a few rows; the tree keeps as much.
      const height = Math.round(Math.max(72, Math.min(box.bottom - e.clientY, box.height - head - 72)));
      $("outlinePane").style.height = `${height}px`;
      $("outlinePane").style.maxHeight = "none";
    };
    const up = () => {
      grip.removeEventListener("pointermove", move);
      grip.classList.remove("dragging");
      const folds = readFolds();
      folds.outlineHeight = parseInt($("outlinePane").style.height, 10) || 0;
      writeFolds(folds);
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("lostpointercapture", up, { once: true });
  });
  // A double click gives the outline its own height back.
  grip.addEventListener("dblclick", () => {
    const folds = readFolds();
    delete folds.outlineHeight;
    writeFolds(folds);
    applyFolds();
  });
}

// ------------------------------------------------------------------ Linux commands
// File > Install a Linux command… and Play LaTeX rain: each types a command
// into the terminal's Shell (tex.js runInShell(), "rrd-shell-run"), which
// starts the machine when it is off, so what it prints and asks is the
// reader's. The Shell's apk sets up Alpine's repositories the first time
// (src/guest/apk.sh).
function openTerminal() {
  if (!(panelShown() && activeTab() === "term")) document.querySelector('[data-rail="term"]').click();
}
function runInShell(command, { terminal = false } = {}) {
  openTerminal();
  document.dispatchEvent(new CustomEvent("rrd-shell-run", { detail: { command, terminal } }));
}
// Package names as Alpine spells them: letters, digits and + . _ -, a space between.
const PACKAGES = /^[A-Za-z0-9][A-Za-z0-9+._-]*(\s+[A-Za-z0-9][A-Za-z0-9+._-]*)*$/;
$("installCommand").addEventListener("click", () => {
  $("apkMsg").hidden = true;
  $("apkDialog").returnValue = "";
  $("apkDialog").showModal();
  $("apkName").focus();
});
for (const pick of document.querySelectorAll("#apkPicks [data-pkg]")) {
  pick.addEventListener("click", () => { $("apkName").value = pick.dataset.pkg; $("apkName").focus(); });
}
$("apkInstall").addEventListener("click", (event) => {
  const names = $("apkName").value.trim();
  if (PACKAGES.test(names)) return;
  event.preventDefault();
  $("apkMsg").textContent = names ? "Package names are letters, digits and + . _ - only, separated by spaces." : "Type a package's name, or choose one above.";
  $("apkMsg").hidden = false;
  $("apkName").focus();
});
// Enter installs: the form's first submit button is Cancel.
$("apkName").addEventListener("keydown", (event) => {
  if (event.key === "Enter") { event.preventDefault(); $("apkInstall").click(); }
});
$("apkDialog").addEventListener("close", () => {
  if ($("apkDialog").returnValue !== "install") return;
  runInShell(`apk add ${$("apkName").value.trim().split(/\s+/).join(" ")}`);
});
$("playRain").addEventListener("click", () => runInShell("latex-rain", { terminal: true }));

// ------------------------------------------------------------------ the status bar
// VS Code's shape: the branch, sync, the machine and the compile's problems
// on the left, the message in the middle, the cursor, the open file's save
// state, where and how Compile builds and the last compile on the right.
// The message, sync, save and compile states are tex.js's own elements
// (#status, #syncstate, #savestate, #compilestate), moved here with their
// ids; the rest is drawn from what tex.js publishes.
const MACHINE_WORD = { off: "Machine off", starting: "Machine starting", on: "Machine on" };
function showStatusMachine() {
  const value = document.documentElement.dataset.machine;
  $("sbMachine").hidden = !value;
  $("sbMachine").querySelector(".sb-text").textContent = MACHINE_WORD[value] || "";
  $("sbMachine").title = MACHINE[value] || "The machine";
}
new MutationObserver(showStatusMachine).observe(document.documentElement, { attributes: true, attributeFilter: ["data-machine"] });
showStatusMachine();
$("sbMachine").addEventListener("click", () => $("machineDot").click());
$("sbSync").addEventListener("click", () => { if (!$("sync").disabled) $("sync").click(); });

// Who moved the branch last, when it was someone else (tex.js "rrd-activity",
// read from the branch's head every half minute): working together without
// a server, this is how one learns the other is there.
let activity = null;
function showActivity() {
  const item = $("sbActivity");
  item.hidden = !activity || activity.mine;
  if (item.hidden) return;
  const when = activity.when ? Date.parse(activity.when) : null;
  item.querySelector("span").textContent = `${activity.author} edited ${relativeTime(when)}`;
  item.title = `The last change on this branch was ${activity.author}'s` +
    `${when ? `, at ${new Date(when).toLocaleTimeString()}` : ""}. Their changes reach this tab by themselves; ` +
    "edits to the same file are merged line by line, and only lines you both changed are asked about.";
}
document.addEventListener("rrd-activity", (event) => { activity = event.detail; showActivity(); });
setInterval(showActivity, 30000);

// The status bar names the branch this tab syncs, always. The top bar's
// second line leaves it out when it reads as the title does (`Personal`),
// and the status bar used to copy that line: every project whose branch
// had no dash or underscore, and was not renamed, showed no branch there.
const showBranch = () => {
  $("sbBranch").hidden = !branch;
  $("sbBranch").querySelector("span").textContent = branch || "";
  // The top bar may cut either line: the whole of both on hover.
  $("projTitle").parentElement.title = [$("projTitle").textContent, branch && `Branch: ${branch}`].filter(Boolean).join("\n");
};
new MutationObserver(showBranch).observe($("projBranch"), { childList: true, characterData: true, subtree: true });
showBranch();

// A click on the branch opens its project folder on the host's website, in
// a new tab (branchPage() in src/host/adapter.js): the branch's top level is
// mostly the machine's chunk objects. Only once tex.js has said which host
// the project is on ("rrd-session"); until then the name is plain text. A
// private repository's page opens for whoever can already read it.
document.addEventListener("rrd-session", (event) => {
  const { host, branch: name } = event.detail || {};
  const link = $("sbBranch");
  let href = null;
  try { href = host && typeof host.branchPage === "function" && name ? host.branchPage(name, "project") : null; } catch { href = null; }
  if (!href) {
    link.removeAttribute("href");
    link.title = "The project's branch";
    return;
  }
  link.href = href;
  link.title = `Open the project's files on ${new URL(href).host}: branch ${name}, in a new tab`;
});

// Who can read the repository, beside the branch: tex.js sets it on the
// root element from what the host answered when it connected.
const VISIBILITY = {
  private: { label: "Private", icon: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
    tip: "Private repository: only the people it is shared with can read this project, its PDFs and its comments" },
  internal: { label: "Internal", icon: '<circle cx="9" cy="8" r="3.2"/><path d="M3.5 19c.6-3.2 2.8-5 5.5-5s4.9 1.8 5.5 5M16 6.5a3 3 0 0 1 0 5.5M17.5 14c1.8.6 2.8 2.3 3 5"/>',
    tip: "Internal repository: everyone signed in to this host can read this project, its PDFs and its comments" },
  public: { label: "Public", icon: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.4 2.3 3.6 5.1 3.6 8.5s-1.2 6.2-3.6 8.5c-2.4-2.3-3.6-5.1-3.6-8.5s1.2-6.2 3.6-8.5"/>',
    tip: "Public repository: anyone can read this project, its PDFs and its comments" }
};
const showVisibility = () => {
  const kind = VISIBILITY[document.documentElement.dataset.repoVisibility];
  const pill = $("repoVis");
  pill.hidden = !kind;
  if (!kind) return;
  pill.className = `vis ${document.documentElement.dataset.repoVisibility}`;
  pill.querySelector("svg").innerHTML = kind.icon;
  pill.querySelector("span").textContent = kind.label;
  pill.title = kind.tip;
};
new MutationObserver(showVisibility).observe(document.documentElement, { attributes: true, attributeFilter: ["data-repo-visibility"] });
showVisibility();

// The problems: the log view's counts, opening it.
function showProblems() {
  const counts = diagnosticCounts(logs.items);
  const err = $("sbProblems").querySelector(".sb-err");
  const warn = $("sbProblems").querySelector(".sb-warn");
  err.querySelector("b").textContent = String(counts.error);
  warn.querySelector("b").textContent = String(counts.warning);
  err.classList.toggle("some", counts.error > 0);
  warn.classList.toggle("some", counts.warning > 0);
  $("sbProblems").title = `The last compile: ${counts.error} error${counts.error === 1 ? "" : "s"}, ` +
    `${counts.warning} warning${counts.warning === 1 ? "" : "s"}${counts.info ? `, ${counts.info} note${counts.info === 1 ? "" : "s"} on boxes` : ""}. Open the logs.`;
}
document.addEventListener("rrd-diagnostics", showProblems);
showProblems();
$("sbProblems").addEventListener("click", () => setLogs(true));

// The cursor: where it is in the open file, and Go to line on a click.
function showCursor() {
  const view = editorView();
  if (!view || !openPath) { $("sbCursor").hidden = true; return; }
  const head = view.state.selection.main.head;
  const line = view.state.doc.lineAt(head);
  const selected = view.state.selection.main.to - view.state.selection.main.from;
  $("sbCursor").textContent = `Ln ${line.number}, Col ${head - line.from + 1}${selected ? ` (${selected} selected)` : ""}`;
  $("sbCursor").hidden = false;
}
document.addEventListener("selectionchange", showCursor);
$("editor").addEventListener("keyup", showCursor);
$("editor").addEventListener("pointerup", showCursor);
new MutationObserver(showCursor).observe($("savestate"), { childList: true, characterData: true, subtree: true });
$("sbCursor").addEventListener("click", () => {
  const view = editorView();
  if (!view) return;
  view.focus();
  gotoLine(view);
});

// Where and how Compile builds. tex.js sets these menus' values without a
// change event and rebuilds their options, so each menu tells the bar
// itself: its value setter wrapped (watchMenu()), its options watched,
// its change heard. They were read once a second. The bar is written only
// when the text moves.
const ENGINE_WORD = { github: "GitHub", wasm: "This tab", machine: "Machine" };
function showCompileSetup() {
  const engine = ENGINE_WORD[$("engineKind").value] || $("engineKind").selectedOptions[0]?.textContent || "";
  const compiler = $("compiler").selectedOptions[0]?.textContent.replace(/\s*\(.*\)$/, "") || "";
  const main = $("mainDoc").value || "";
  const text = [engine, compiler, main].filter(Boolean).join(" · ");
  if ($("sbCompile").textContent !== text) $("sbCompile").textContent = text;
}
function watchMenu(select) {
  const own = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
  Object.defineProperty(select, "value", {
    configurable: true, enumerable: true,
    get() { return own.get.call(this); },
    set(value) { own.set.call(this, value); queueMicrotask(showCompileSetup); }
  });
  select.addEventListener("change", showCompileSetup);
  new MutationObserver(showCompileSetup).observe(select, { childList: true, subtree: true, characterData: true });
}
for (const id of ["engineKind", "compiler", "mainDoc"]) watchMenu($(id));
showCompileSetup();
$("sbCompile").addEventListener("click", (event) => {
  event.stopPropagation();
  $("compileMenuBtn").click();
});

// The last compile's passes, summed up as tex.js counts them
// (passSummary(): passes on the machine, TeX runs in the tab and on GitHub),
// and in the tooltip why that many, then each row on its own line.
new MutationObserver(() => {
  const list = $("passes");
  const rows = [...list.querySelectorAll(".p")].map((row) => row.textContent.replace(/\s+/g, " ").trim());
  $("sbPasses").hidden = !rows.length;
  $("sbPasses").textContent = list.dataset.summary || rows[0] || "";
  $("sbPasses").title = [list.dataset.why, rows.join("\n")].filter(Boolean).join("\n\n");
}).observe($("passes"), { childList: true, subtree: true, attributes: true, attributeFilter: ["data-summary", "data-why"] });

new MutationObserver(() => { if (booted()) opened(); })
  .observe($("switch"), { attributes: true, attributeFilter: ["disabled"] });

// The branch's files are on screen before the machine is up (tex.js
// showGlance()): the opening screen steps aside for them, and the status
// line says the boot goes on.
new MutationObserver(() => { if (document.documentElement.dataset.glance && !opening.hidden) opened(); })
  .observe(document.documentElement, { attributes: true, attributeFilter: ["data-glance"] });

new MutationObserver(() => {
  if (booted()) return;
  if ($("boot").disabled) {
    // Started (again): the form steps aside while it runs.
    bootStarted = true;
    opening.classList.remove("failed");
    $("openingError").hidden = true;
    $("conn").hidden = true;
  } else if (bootStarted) {
    failed($("status").className.includes("bad") ? $("status").textContent : "");
  }
}).observe($("boot"), { attributes: true, attributeFilter: ["disabled"] });

// A connection the token could not make never starts a boot: say why.
new MutationObserver(() => {
  if (!booted() && !$("boot").disabled && $("status").className.includes("bad")) failed($("status").textContent);
}).observe($("status"), { attributes: true, attributeFilter: ["class"] });

{
  let auth = null;
  try { auth = readAuth({ session: sessionStorage, local: localStorage }); } catch { /* no storage */ }
  const kind = params.get("host") || (auth && auth.kind);
  if (!auth || auth.kind !== kind) {
    opening.classList.add("failed");
    $("openingStep").textContent = "Sign in to open this project.";
    $("conn").hidden = false;
    $("token").focus();
    if ((kind || "github") === "github") offerGithubSignin();
  }
}

/**
 * No sign-in in this tab (a link opened in a new tab or another browser,
 * or shared; without "Keep me signed in" the sign-in is the tab's): GitHub's
 * own sign-in, where the site offers it, is the card's first way in, and
 * the token form folds behind "Use an access token instead". The card
 * offered only the token form, and named the projects page with no way to
 * it. The sign-in itself is the projects page's (?signin=open), which comes
 * straight back to this address once signed in (src/tex/projects.js
 * returnTarget(), the way Sign in again comes back). Offered as the
 * projects page offers it: signin.json names a relay for this hostname, or
 * the bridge on loopback runs GitHub's flow.
 */
const SIGNIN_WITH = "rrd.signinWith";   // the projects page's: how this browser last came in
async function offerGithubSignin() {
  let offered = !!(await loadSignin());
  if (!offered) {
    try {
      const status = await (await fetch("http://localhost:9000/_bridge/status", { signal: AbortSignal.timeout(1500) })).json();
      offered = !!status.github;
    } catch { /* no bridge */ }
  }
  // Connected or opening meanwhile (a token typed), or the sign-in ended
  // (signedOutCard()): nothing to offer.
  if (!offered || signedOut || booted() || !opening.classList.contains("failed") || $("openingError").textContent) return;
  let last = null;
  try { last = localStorage.getItem(SIGNIN_WITH); } catch { /* storage refused */ }
  $("signinGithub").hidden = false;
  // A browser that last came in with a token keeps the form open, as the
  // projects page's fold does; so does a token already typed while this was asked.
  if (last === "token" || $("token").value) return;
  $("conn").hidden = true;
  $("useToken").hidden = false;
  $("signinGithub").focus();
}
$("signinGithub").addEventListener("click", () => {
  const back = new URLSearchParams(location.search);
  back.delete("seed");   // a new project's files were written when it opened
  const rest = back.toString();
  const query = new URLSearchParams({ signin: "open", return: location.pathname + (rest ? `?${rest}` : "") });
  if (params.get("api")) query.set("api", params.get("api"));   // the projects page's development seam, taken only on this computer
  location.assign(`./projects.html?${query}`);
});
$("useToken").addEventListener("click", () => {
  $("useToken").hidden = true;
  $("conn").hidden = false;
  $("token").focus();
});

$("connect").addEventListener("click", () => { $("openingError").hidden = true; });
$("showBootLog").addEventListener("click", () => document.querySelector('#panel .tab[data-pane="boot"]').click());

// ------------------------------------------------------------------ BusyTeX's copy

const MB = (bytes) => (bytes >= 1073741824 ? `${(bytes / 1073741824).toFixed(1)} GB` : `${Math.round(bytes / 1048576)} MB`);

/** The settings' line on what this browser keeps of BusyTeX, and whether it may be cleared. */
async function showStorage() {
  const line = $("busytexStore");
  const r = await storageReport();
  const has = r.packs || r.caches.length > 0;
  const used = r.usage != null && r.quota != null ? `This site uses ${MB(r.usage)} of the ${MB(r.quota)} the browser allows. ` : "";
  const what = has ? "BusyTeX is kept in this browser" : "BusyTeX is not in this browser yet; the first compile in the tab downloads it";
  const kept = r.persisted
    ? ", and the browser will not clear it on its own."
    : has ? ", but the browser may clear it when the disk runs low." : ".";
  line.textContent = used + what + kept;
  line.classList.toggle("warn", has && !r.persisted);
  $("busytexKeep").hidden = !!r.persisted;
  $("busytexClear").disabled = !has;
}

$("busytexKeep").addEventListener("click", async (event) => {
  event.stopPropagation();
  const kept = await keepStorage();
  await showStorage();
  if (!kept) {
    $("busytexStore").textContent += " The browser did not agree to keep it: Chrome decides by how the site is used (a bookmark helps); freeing disk space is what stops the clearing.";
  }
});

let clearArmed = null;
$("busytexClear").addEventListener("click", async (event) => {
  event.stopPropagation();
  const button = $("busytexClear");
  // Twice to clear: the next compile in the tab downloads ~400 MB again.
  if (!clearArmed) {
    button.textContent = "Click again to clear it";
    clearArmed = setTimeout(() => { clearArmed = null; button.textContent = "Clear BusyTeX's copy"; }, 4000);
    return;
  }
  clearTimeout(clearArmed);
  clearArmed = null;
  button.textContent = "Clear BusyTeX's copy";
  const done = await clearBusytexCopy();
  await showStorage();
  $("busytexStore").textContent = done.database === "after-reload"
    ? "Cleared the engine files. The packs are in use by this tab and go when it reloads."
    : "Cleared. The next compile in the tab downloads BusyTeX again.";
});

// Home goes through Close project once the machine runs, so the work is
// synced first; before that there is nothing of this tab's to lose.
$("home").addEventListener("click", (event) => {
  // A new tab or window asked for: this one stays as it is.
  if (event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (booted()) {
    event.preventDefault();
    $("switch").click();
  }
});

if (booted()) opened();
refreshChecks();
fromTree();
fromSaveLine();
