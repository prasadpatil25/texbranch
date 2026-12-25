// editor.html's writing tools: find and replace across the project, a
// citation from its DOI, and the formula at the cursor drawn as it is typed.
//
// What each works out is in src/tex/ (search.js, doi.js, mathml.js), where
// it is tested; this is their dialogs and the editor's tooltip. They reach
// the project through tex.js ("rrd-project"), which reads and writes on the
// machine's disk or a session's copy alike; the open file is changed in the
// editor instead, so its undo history keeps the change.

import { StateField } from "@codemirror/state";
import { showTooltip } from "@codemirror/view";
import { searchFiles, replaceMatches, queryPattern, isSearchable, MATCH_LIMIT } from "../src/tex/search.js";
import { doiIn, fetchEntry, parseEntry, entryKey, tidyEntry, keyOfDoi, appendEntry, bibFilesIn } from "../src/tex/doi.js";
import { mathRanges, mathMacros, toMathML } from "../src/tex/mathml.js";
import { bibEntries } from "../src/tex/assist.js";
import { applyEdit } from "../src/tex/editing.js";

const $ = (id) => document.getElementById(id);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : word === "match" ? "es" : "s"}`;

/** tex.js's reach into the project, or null before one is open. */
function project() {
  let api = null;
  document.dispatchEvent(new CustomEvent("rrd-project", { detail: { take: (given) => { api = given; } } }));
  return api;
}

export function initTools({ editorView, flash }) {
  /** The open file's view, when it is text and may be changed. */
  const openView = (api) => {
    const view = editorView();
    return view && api.current && !view.state.readOnly ? view : null;
  };

  /** Texts of the project's files, the open one as the editor has it. */
  async function texts(api, accept) {
    const read = await api.read(accept);
    const view = openView(api);
    if (view && accept(api.current)) read.set(api.current, view.state.doc.toString());
    return read;
  }

  /**
   * Change files by path: `change(path, text)` answers the new text, or
   * null for none; `text` is null for a file that is not there. Resolves to
   * what each changed file held and holds now.
   */
  async function update(api, paths, change) {
    const done = new Map();
    const view = openView(api);
    const here = view && paths.includes(api.current) ? api.current : null;
    const rest = paths.filter((path) => path !== here);
    if (rest.length) for (const [path, both] of await api.update(rest, change)) done.set(path, both);
    if (here) {
      const before = view.state.doc.toString();
      const after = change(here, before);
      if (after !== null && after !== before) {
        // The part that differs alone, so the cursor and the folds stay.
        let from = 0;
        while (from < before.length && before[from] === after[from]) from++;
        let end = 0;
        while (end < before.length - from && end < after.length - from && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
        if (!applyEdit(view, { changes: { from, to: before.length - end, insert: after.slice(from, after.length - end) }, userEvent: "input" })) {
          throw new Error(`${here} takes no edits while the machine starts or stops`);
        }
        done.set(here, { before, after: view.state.doc.toString() });
      }
    }
    return done;
  }

  // ---------------------------------------------------------- find in the project

  const found = { matches: [], undo: null, seq: 0 };
  const options = () => ({ matchCase: $("searchCase").checked, wholeWord: $("searchWord").checked, regex: $("searchRegex").checked });
  const say = (text, warn = false) => { $("searchMsg").textContent = text; $("searchMsg").classList.toggle("warn", warn); };

  async function search() {
    const seq = ++found.seq;
    const api = project();
    const query = $("searchQuery").value;
    found.matches = [];
    $("searchReplaceAll").disabled = true;
    if (!api) { say("The project is still opening.", true); return; }
    if (!query) { say(""); $("searchResults").replaceChildren(); return; }
    try { queryPattern(query, options()); } catch (err) {
      say(`Not a regular expression: ${err.message.replace(/^Invalid regular expression: /, "")}`, true);
      $("searchResults").replaceChildren();
      return;
    }
    say("Searching…");
    let result;
    try { result = searchFiles(await texts(api, isSearchable), query, options()); } catch (err) {
      if (seq === found.seq) say(`The project could not be read: ${err.message}`, true);
      return;
    }
    // A later query's answer is the one to show.
    if (seq !== found.seq) return;
    found.matches = result.matches;
    say(!result.matches.length ? "No matches." : result.more
      ? `The first ${MATCH_LIMIT} matches. Narrow the search to replace.`
      : `${plural(result.matches.length, "match")} in ${plural(result.files, "file")}.`);
    $("searchReplaceAll").disabled = !result.matches.length || result.more;
    draw(result.matches);
  }

  function draw(matches) {
    const list = $("searchResults");
    list.replaceChildren();
    let path = null;
    for (const match of matches) {
      if (match.path !== path) {
        path = match.path;
        const head = document.createElement("div");
        head.className = "search-file";
        head.textContent = path;
        list.append(head);
      }
      const row = document.createElement("button");
      row.type = "button";
      row.className = "search-row";
      const line = document.createElement("span");
      line.className = "search-line";
      line.textContent = String(match.line);
      const text = document.createElement("span");
      const mark = document.createElement("mark");
      mark.textContent = match.text;
      text.append(match.before, mark, match.after);
      row.append(line, text);
      row.addEventListener("click", () => {
        $("searchDialog").close();
        document.dispatchEvent(new CustomEvent("rrd-goto", { detail: { file: match.path, line: match.line } }));
      });
      list.append(row);
    }
  }

  async function replaceAll() {
    const api = project();
    if (!api || !found.matches.length) return;
    const query = $("searchQuery").value;
    const replacement = $("searchReplacement").value;
    const chosen = options();
    const paths = [...new Set(found.matches.map((m) => m.path))];
    let count = 0;
    $("searchReplaceAll").disabled = true;
    say("Replacing…");
    try {
      const done = await update(api, paths, (path, text) => {
        if (text === null) return null;
        const out = replaceMatches(text, query, replacement, chosen);
        count += out.count;
        return out.count ? out.text : null;
      });
      found.undo = done;
      $("searchUndo").hidden = !done.size;
      await search();
      say(`Replaced ${plural(count, "match")} in ${plural(done.size, "file")}.`);
    } catch (err) {
      say(`Not everything was replaced: ${err.message}`, true);
    }
  }

  async function undoReplace() {
    const api = project();
    const undo = found.undo;
    if (!api || !undo) return;
    found.undo = null;
    $("searchUndo").hidden = true;
    let kept = 0;
    try {
      const back = await update(api, [...undo.keys()], (path, text) => {
        // The editor holds a file with Windows line endings without them.
        const as = (kept) => (text !== null && text.includes("\r\n") ? kept : kept.replace(/\r\n/g, "\n"));
        if (text === as(undo.get(path).after)) return as(undo.get(path).before);
        kept++;
        return null;
      });
      await search();
      say(`Put back ${plural(back.size, "file")}.${kept ? ` ${plural(kept, "file")} changed since and ${kept === 1 ? "was" : "were"} left.` : ""}`);
    } catch (err) {
      // Asked again, it puts back what this one did not.
      found.undo = undo;
      $("searchUndo").hidden = false;
      say(`Not everything was put back: ${err.message}`, true);
    }
  }

  function openProjectSearch() {
    const view = editorView();
    const selected = view ? view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to) : "";
    if (selected && !selected.includes("\n") && selected.length < 200) $("searchQuery").value = selected;
    $("searchDialog").showModal();
    $("searchQuery").select();
    search();
  }

  let typing = null;
  $("searchQuery").addEventListener("input", () => { clearTimeout(typing); typing = setTimeout(search, 250); });
  for (const id of ["searchCase", "searchWord", "searchRegex"]) $(id).addEventListener("change", search);
  $("searchForm").addEventListener("submit", (event) => {
    if (event.submitter && event.submitter.value === "cancel") return;
    event.preventDefault();
    clearTimeout(typing);
    search();
  });
  $("searchReplaceAll").addEventListener("click", replaceAll);
  $("searchUndo").addEventListener("click", undoReplace);
  $("projectSearch").addEventListener("click", openProjectSearch);
  document.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === "f" && !document.querySelector("dialog[open]")) {
      event.preventDefault();
      openProjectSearch();
    }
  });

  // ---------------------------------------------------------- a citation from its DOI

  const cite = { doi: null, entry: null, key: null, has: null, seq: 0, adding: false };
  const citeSay = (text, warn = false) => { $("doiMsg").textContent = text; $("doiMsg").classList.toggle("warn", warn); };

  function resetCite() {
    cite.seq++;
    cite.entry = cite.has = null;
    $("doiFound").hidden = true;
    $("doiAdd").disabled = true;
    $("doiAdd").textContent = "Add and cite";
  }

  async function lookUp() {
    const api = project();
    resetCite();
    const seq = cite.seq;
    if (!api) { citeSay("The project is still opening.", true); return; }
    const doi = doiIn($("doiInput").value);
    if (!doi) { citeSay("That is not a DOI. One looks like 10.1109/5.771073; an arXiv number works too.", true); return; }
    citeSay("Asking doi.org…");
    try {
      const all = await texts(api, (path) => /\.(?:tex|bib|ltx)$/i.test(path));
      const bibs = [...all].filter(([path]) => /\.bib$/i.test(path));
      const taken = new Set(bibs.flatMap(([, text]) => bibEntries(text).map((e) => e.key)));
      const holder = bibs.map(([path, text]) => ({ path, key: keyOfDoi(text, doi) })).find((b) => b.key);
      if (seq !== cite.seq) return;
      if (holder) {
        cite.has = holder.key;
        cite.key = holder.key;
        citeSay(`${holder.path} already has it, as ${holder.key}.`);
        $("doiAdd").textContent = "Cite it";
        $("doiAdd").disabled = false;
        return;
      }
      const parsed = parseEntry(await fetchEntry(doi));
      if (seq !== cite.seq) return;
      cite.key = entryKey(parsed, taken);
      cite.entry = tidyEntry(parsed, cite.key);
      // The ones the document reads first, then any other in the project.
      const named = [...all].filter(([path]) => !/\.bib$/i.test(path)).flatMap(([, text]) => bibFilesIn(text));
      const paths = [...new Set([...named.filter((path) => all.has(path)), ...bibs.map(([path]) => path), ...named])];
      const list = paths.length ? paths : ["references.bib"];
      $("doiBib").replaceChildren(...list.map((path) => new Option(all.has(path) ? path : `${path} (new file)`, path)));
      $("doiEntry").textContent = cite.entry;
      $("doiFound").hidden = false;
      $("doiAdd").disabled = false;
      citeSay(named.length ? "" : "No document here reads a .bib file yet. Add \\bibliography{references} where the references go.");
      $("doiAdd").focus();
    } catch (err) {
      if (seq === cite.seq) citeSay(err.message, true);
    }
  }

  async function addCitation() {
    const api = project();
    // Pressed twice, the entry went into the file twice.
    if (!api || !(cite.entry || cite.has) || cite.adding) return;
    const path = $("doiBib").value;
    cite.adding = true;
    try {
      if (cite.entry) await update(api, [path], (_, text) => appendEntry(text, cite.entry));
    } catch (err) {
      citeSay(`The entry was not added: ${err.message}`, true);
      return;
    } finally {
      cite.adding = false;
    }
    $("doiDialog").close();
    const view = openView(api);
    const cited = view && /\.(?:tex|ltx)$/i.test(api.current);
    if (cited) putCitation(view, cite.key);
    flash(`${cite.entry ? `Added ${cite.key} to ${path}` : `${cite.key} is in the bibliography`}${cited ? " and cited it here." : "."}`, "ok");
  }

  $("doiCite").addEventListener("click", () => {
    resetCite();
    citeSay("");
    $("doiInput").value = "";
    $("doiDialog").showModal();
    $("doiInput").focus();
  });
  $("doiInput").addEventListener("input", () => { resetCite(); citeSay(""); });
  $("doiForm").addEventListener("submit", (event) => {
    if (event.submitter && event.submitter.value === "cancel") return;
    event.preventDefault();
    if ($("doiAdd").disabled) lookUp(); else addCitation();
  });
  $("doiLookUp").addEventListener("click", lookUp);
  $("doiAdd").addEventListener("click", addCitation);

  // ---------------------------------------------------------- the formula at the cursor

  const MATH_KEY = "editor.mathPreview";
  let mathOn = true;
  try { mathOn = localStorage.getItem(MATH_KEY) !== "0"; } catch { /* on */ }
  let shared = new Map();
  let lastDoc = null;
  let lastRanges = [];
  let lastMacros = shared;

  /** The formulas and macros of a document, worked out once a version of it. */
  function readDoc(doc) {
    if (doc === lastDoc) return;
    lastDoc = doc;
    const text = doc.length <= 1000000 ? doc.toString() : "";
    lastRanges = mathRanges(text);
    lastMacros = new Map([...shared, ...mathMacros(text)]);
  }

  function previewAt(state) {
    if (!mathOn) return null;
    const api = project();
    if (!api || !/\.(?:tex|ltx|sty|cls)$/i.test(api.current || "")) return null;
    const head = state.selection.main.head;
    readDoc(state.doc);
    const range = lastRanges.find((r) => r.from < head && head < r.to);
    if (!range || range.content[1] - range.content[0] > 5000) return null;
    const content = state.sliceDoc(...range.content);
    if (!content.trim()) return null;
    const { markup, unknown } = toMathML(content, { display: range.display, env: range.env, macros: lastMacros });
    return {
      // Clear of the line being typed, and of the completions below it.
      pos: range.display ? range.to : range.from,
      above: !range.display,
      strictSide: false,
      arrow: false,
      create: () => {
        const dom = document.createElement("div");
        dom.className = "math-preview";
        dom.setAttribute("aria-hidden", "true");
        // Built by toMathML() from escaped text alone.
        dom.innerHTML = markup;
        if (unknown.length) dom.title = `Not drawn here: ${unknown.map((name) => `\\${name}`).join(", ")}. The compile draws it.`;
        return { dom };
      }
    };
  }

  const mathField = StateField.define({
    create: (state) => previewAt(state),
    update: (tip, tr) => (tr.docChanged || tr.selection || tr.effects.length || tr.reconfigured ? previewAt(tr.state) : tip),
    provide: (field) => showTooltip.from(field)
  });
  const extensions = [mathField];
  const handOver = () => document.dispatchEvent(new CustomEvent("rrd-editor-extensions", { detail: { source: "math", extensions: mathOn ? extensions : [] } }));
  handOver();
  document.addEventListener("rrd-editor-ready", handOver);

  // Macros the other files define, of those the page has read already: the
  // compile reads them all, so none is fetched for this.
  function refreshShared() {
    const api = project();
    if (!api) return;
    shared = new Map();
    for (const [, text] of api.known((path) => /\.(?:tex|sty|cls)$/i.test(path))) for (const [name, macro] of mathMacros(text)) shared.set(name, macro);
    lastDoc = null;
  }
  document.addEventListener("rrd-diagnostics", refreshShared);
  document.addEventListener("rrd-files", refreshShared);

  const showMath = () => { $("mathToggle").querySelector(".check").textContent = mathOn ? "✓" : ""; $("mathToggle").setAttribute("aria-pressed", String(mathOn)); };
  $("mathToggle").addEventListener("click", () => {
    mathOn = !mathOn;
    try { localStorage.setItem(MATH_KEY, mathOn ? "1" : "0"); } catch { /* this visit only */ }
    showMath();
    handOver();
  });
  showMath();
}

/** `\cite{key}` at the cursor, or the key among those of the citation it is in. */
function putCitation(view, key) {
  const { state } = view;
  const at = state.selection.main.to;
  const before = state.sliceDoc(state.doc.lineAt(at).from, at);
  const inside = /\\[A-Za-z]*cite[A-Za-z]*\*?(?:\[[^\]]*\])*\{([^}]*)$/.exec(before);
  const text = !inside ? `\\cite{${key}}` : inside[1].trim() && !/,\s*$/.test(inside[1]) ? `,${key}` : key;
  view.dispatch({ changes: { from: at, insert: text }, selection: { anchor: at + text.length }, scrollIntoView: true, userEvent: "input" });
  view.focus();
}
