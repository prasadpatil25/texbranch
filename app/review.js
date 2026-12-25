// Review on editor.html: comments and suggested changes, Overleaf's Review
// panel in the PDF pane's place (as the log view is), with the text each
// thread is on highlighted in the editor.
//
// The record is the project's `-review` ref (src/tex/review.js), read when a
// project opens and every 30 s while the tab is shown, written by thread id
// so two reviewers' changes both land. tex.js says which project is open and
// through which host ("rrd-session"), takes this module's editor extension
// into every file's state ("rrd-editor-extensions"), and says when a file is
// renamed ("rrd-renamed") so its threads follow it. Everything else is the
// editor's own: a suggestion accepted is an ordinary edit made in the open
// file, saved and synced like typing.

import { StateField, StateEffect } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import {
  emptyReview, readReview, updateReview, ReviewReads, addThread, reply, resolve, reopen, removeThread, renameFile,
  openThreads, anchorAt, locate, newId, reviewRef
} from "../src/tex/review.js";
import { relativeTime } from "../src/tex/projects.js";
import { applyEdit } from "../src/tex/editing.js";

const POLL_MS = 30000;
const $ = (id) => document.getElementById(id);

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key === "dataset") Object.assign(node.dataset, value);
    else if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  for (const child of children) if (child != null && child !== false) node.append(child);
  return node;
}

// --- the editor's highlights ------------------------------------------------------

const setMarks = StateEffect.define();
class InsertMark extends WidgetType {
  constructor(id) { super(); this.id = id; }
  eq(other) { return other.id === this.id; }
  toDOM() { return el("span", { class: "review-insert", dataset: { thread: this.id }, title: "A suggested insertion: open Review" }); }
}
const marksField = StateField.define({
  create: () => Decoration.none,
  update(marks, tr) {
    marks = marks.map(tr.changes);
    for (const e of tr.effects) if (e.is(setMarks)) marks = e.value;
    return marks;
  },
  provide: (f) => EditorView.decorations.from(f)
});
const marksTheme = EditorView.baseTheme({
  ".review-mark": { backgroundColor: "rgba(232, 179, 57, .28)", borderBottom: "2px solid rgba(214, 150, 20, .75)", cursor: "pointer" },
  ".review-mark.suggest": { backgroundColor: "rgba(66, 133, 200, .18)", borderBottom: "2px dashed rgba(52, 110, 180, .8)" },
  ".review-mark.on": { backgroundColor: "rgba(232, 179, 57, .5)" },
  ".review-insert": { display: "inline-block", width: "2px", height: "1.1em", verticalAlign: "text-bottom", background: "rgb(52, 110, 180)", cursor: "pointer" }
});

/**
 * @param {Object} o
 * @param {() => EditorView|null} o.editorView the CodeMirror view tex.js made
 * @param {() => string} o.openPath the file open in it
 * @param {(path: string) => Promise<boolean>} o.waitOpen resolves when that file is the open one
 * @param {() => void} o.onOpen the view is opening: the log view closes
 */
export function initReview({ editorView, openPath, waitOpen, onOpen }) {
  // drafts: each thread's unsent reply, by id. The list is drawn again
  // whenever the record changes (every 30 s when someone else wrote), and a
  // reply being typed went with the card it was typed in.
  // files: the project's paths as tex.js last listed them, null until then.
  // read: the record as last read (readReview()'s answer), whose commit the
  // shared listing is compared with; fed: tex.js's check lists the refs
  // ("rrd-heads"), so this module asks for nothing until its ref moves.
  const st = { host: null, branch: null, me: "", review: emptyReview(), show: "open", compose: null, focus: null, loaded: false,
               drafts: new Map(), files: null, scrolledTo: null, composeUnsent: null, read: null, reads: null, fed: false };
  const extensions = [marksField, marksTheme];
  const handOver = () => document.dispatchEvent(new CustomEvent("rrd-editor-extensions", { detail: { extensions } }));
  handOver();

  const isOpen = () => !$("reviewView").hidden;
  function setOpen(open) {
    if (open) onOpen();
    $("reviewView").hidden = !open;
    $("pdfpane").classList.toggle("review-open", open);
    $("reviewBtn").setAttribute("aria-pressed", String(open));
    if (open) render();
  }
  const say = (text, kind = "") => { const m = $("reviewMsg"); m.hidden = !text; m.textContent = text || ""; m.className = `review-msg ${kind}`; };

  // --- the record -----------------------------------------------------------------
  async function load() {
    if (!st.host) return;
    const { host, branch } = st;
    const current = st.reads.begin();
    try {
      // A head that has not moved returns the record read last time, its
      // tree and file not read again.
      const read = await readReview(host, branch, { since: st.read });
      if (host !== st.host || branch !== st.branch) return;
      // Overtaken by a change made here, or a lagging read of the ref: the
      // next listing's head is not the one kept, and is read then.
      if (!current(read.commit)) return;
      st.read = read;
      const { review } = read;
      const changed = JSON.stringify(review) !== JSON.stringify(st.review);
      st.review = review;
      st.loaded = true;
      if (changed) { render(); mark(); }
    } catch (err) {
      if (isOpen()) say(`The review could not be read: ${err.message}`, "bad");
    }
  }
  async function change(fn, message) {
    if (!st.host) throw new Error("Open the project first.");
    const { host, branch, reads } = st;
    let made = null;
    const review = await updateReview(host, branch, fn, { message, onCommit: (m) => { made = m; reads.wrote(m); } });
    if (host !== st.host || branch !== st.branch) return;
    // A later change of this page's already stands on this one, and is shown.
    if (made && reads.behind.has(made.commit)) return;
    st.review = review;
    if (made) st.read = { review, commit: made.commit, blob: made.blob };
    render();
    mark();
  }
  const now = () => new Date().toISOString();

  document.addEventListener("rrd-session", (event) => {
    const { host, branch, login } = event.detail || {};
    st.host = host; st.branch = branch; st.me = login || "";
    st.review = emptyReview();
    st.loaded = false;
    st.read = null;
    st.reads = new ReviewReads();
    st.fed = false;
    st.drafts.clear();
    handOver();
    for (const b of [$("addComment"), $("addSuggestion")]) b.disabled = false;
    load();
  });
  // tex.js's check lists the branch's refs in one read where the host has
  // one (GitHub, conditionally: a 304 when nothing moved). The record is
  // read when its ref's head is not the one read last; until a listing
  // comes, and on a host without one, this module asks on its own, as it
  // did every 30 s: four requests each time on GitHub.
  document.addEventListener("rrd-heads", (event) => {
    const { host, branch, heads } = event.detail || {};
    if (!st.host || host !== st.host || branch !== st.branch || !heads) return;
    st.fed = true;
    const head = heads.get(reviewRef(branch)) ?? null;
    if (!st.reads.behind.has(head) && (!st.read || head !== st.read.commit)) load();
  });
  setInterval(() => { if (document.visibilityState === "visible" && !st.fed) load(); }, POLL_MS);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && !st.fed) load(); });
  // Asked for at once, as tex.js's branch check is (the smoke test): that
  // check's listing answers for this record when it is fed one.
  document.addEventListener("rrd-check-branch", () => { if (!st.fed) load(); });
  document.addEventListener("rrd-renamed", (event) => {
    const { from, to } = event.detail || {};
    if (!st.host || !st.review.threads.some((t) => t.file === from || t.file.startsWith(`${from}/`))) return;
    change((r) => renameFile(r, from, to), `move threads from ${from} to ${to}`).catch((err) => say(err.message, "bad"));
  });

  // Which threads' files are gone (deleted, or renamed by someone else) is
  // drawn on their cards; asked to show one, the list says so at once.
  const gone = (thread) => !!st.files && !st.files.has(thread.file);
  document.addEventListener("rrd-files", (event) => {
    const before = st.review.threads.filter(gone).map((t) => t.id).join();
    st.files = new Set((event.detail && event.detail.files) || []);
    if (isOpen() && st.review.threads.filter(gone).map((t) => t.id).join() !== before) render();
  });

  // Text typed into Review and not sent is work "Leave site?" counts, as
  // tex.js counts the editor's.
  addEventListener("beforeunload", (event) => {
    const unsent = [...st.drafts.values()].some((text) => text.trim()) || (st.composeUnsent && st.composeUnsent());
    if (!unsent) return;
    event.preventDefault();
    event.returnValue = "";
  });

  // --- highlights in the open file ------------------------------------------------
  function mark() {
    const view = editorView();
    const path = openPath();
    if (!view || !path) return;
    const text = view.state.doc.toString();
    const ranges = [];
    for (const t of openThreads(st.review)) {
      if (t.file !== path) continue;
      const at = locate(text, t.anchor);
      if (!at) continue;
      if (at.from === at.to) {
        ranges.push(Decoration.widget({ widget: new InsertMark(t.id), side: 1 }).range(at.from));
      } else {
        ranges.push(Decoration.mark({ class: `review-mark${t.kind === "suggestion" ? " suggest" : ""}${st.focus === t.id ? " on" : ""}`,
          attributes: { "data-thread": t.id, title: t.kind === "suggestion" ? "A suggested change: open Review" : "A comment: open Review" } }).range(at.from, at.to));
      }
    }
    ranges.sort((a, b) => a.from - b.from || a.value.startSide - b.value.startSide);
    try { view.dispatch({ effects: setMarks.of(Decoration.set(ranges, true)) }); } catch { /* the field is not in this state yet */ }
  }
  // A click on highlighted text opens its thread.
  document.addEventListener("click", (event) => {
    const hit = event.target.closest && event.target.closest("#editor [data-thread]");
    if (!hit) return;
    st.focus = hit.dataset.thread;
    st.show = st.review.threads.find((t) => t.id === st.focus)?.resolved ? "resolved" : "open";
    setOpen(true);
    mark();
  });

  // --- starting a thread ------------------------------------------------------------
  function startThread(kind) {
    const view = editorView();
    const path = openPath();
    if (!st.host || !view || !path) { say("Open a file of the project first.", "bad"); setOpen(true); return; }
    const text = view.state.doc.toString();
    let { from, to } = view.state.selection.main;
    if (kind === "comment" && from === to) {
      // Nothing selected: the comment is on the cursor's line.
      const line = view.state.doc.lineAt(from);
      from = line.from; to = line.to;
      if (from === to) { say("Select the text to comment on.", "bad"); setOpen(true); return; }
    }
    st.compose = { kind, file: path, anchor: anchorAt(text, from, to) };
    st.show = "open";
    setOpen(true);
    say("");
    renderCompose();
  }
  $("addComment").addEventListener("click", () => startThread("comment"));
  $("addSuggestion").addEventListener("click", () => startThread("suggestion"));

  function renderCompose() {
    const box = $("reviewCompose");
    box.replaceChildren();
    box.hidden = !st.compose;
    st.composeUnsent = null;
    if (!st.compose) return;
    const { kind, file, anchor } = st.compose;
    const suggest = kind === "suggestion";
    const quote = el("div", { class: "rv-quote" }, el("span", { class: "rv-where", textContent: `${file}:${anchor.line}` }),
      anchor.quote ? el("q", { textContent: clip(anchor.quote) }) : el("em", { textContent: "insert at the cursor" }));
    const replacement = suggest ? el("textarea", { class: "rv-text mono", rows: 3, value: anchor.quote, "aria-label": "Replace with",
      placeholder: "Replace with..." }) : null;
    const note = el("textarea", { class: "rv-text", rows: suggest ? 2 : 3, "aria-label": suggest ? "Why (optional)" : "Comment",
      placeholder: suggest ? "Why (optional)" : "Add a comment..." });
    const save = el("button", { type: "button", class: "primary", textContent: suggest ? "Suggest" : "Comment" });
    const cancel = el("button", { type: "button", textContent: "Cancel" });
    box.append(el("div", { class: "rv-compose-title", textContent: suggest ? "Suggest a change" : "New comment" }), quote,
      suggest ? el("label", { class: "rv-label", textContent: "Replace with" }) : null, replacement, note,
      el("div", { class: "rv-actions" }, cancel, save));
    (replacement || note).focus();
    st.composeUnsent = () => !!note.value.trim() || (!!replacement && replacement.value !== anchor.quote);
    cancel.addEventListener("click", () => { st.compose = null; renderCompose(); });
    const submit = async () => {
      const text = note.value.trim();
      if (!suggest && !text) { note.focus(); return; }
      if (suggest && replacement.value === anchor.quote) { say("The suggestion is the same as the text.", "bad"); replacement.focus(); return; }
      save.disabled = true;
      const id = newId();
      try {
        await change((r) => addThread(r, { id, kind, file, anchor, text, replacement: suggest ? replacement.value : undefined, author: st.me, when: now() }),
          `${suggest ? "suggest a change" : "comment"} in ${file}`);
        st.compose = null;
        st.focus = id;
        renderCompose();
        render();
        mark();
        say("");
      } catch (err) {
        save.disabled = false;
        say(`It could not be saved: ${err.message}`, "bad");
      }
    };
    save.addEventListener("click", submit);
    for (const area of [note, replacement].filter(Boolean)) {
      area.addEventListener("keydown", (event) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); submit(); } });
    }
  }

  // --- the list -----------------------------------------------------------------------
  const clip = (text, n = 220) => (text.length > n ? `${text.slice(0, n)}...` : text);
  const ago = (when) => relativeTime(when ? Date.parse(when) : null);

  async function jump(thread) {
    // Asked of a file that is not there, the editor waited six seconds for it.
    if (gone(thread)) { say(`${thread.file} is no longer in the project.`, "bad"); return null; }
    document.dispatchEvent(new CustomEvent("rrd-open", { detail: { path: thread.file } }));
    if (!await waitOpen(thread.file)) return null;
    const view = editorView();
    const at = locate(view.state.doc.toString(), thread.anchor);
    if (at) {
      view.dispatch({ selection: { anchor: at.from, head: at.to }, scrollIntoView: true });
      view.focus();
    }
    return at;
  }

  async function accept(thread, button) {
    button.disabled = true;
    try {
      const at = await jump(thread);
      if (!at) {
        if (gone(thread)) return;
        say(`The text this suggestion changes is no longer in ${thread.file}: reject it, or make the change by hand.`, "bad");
        return;
      }
      // Resolved only once the text has it: an edit the editor refused left
      // the suggestion marked accepted and the file as it was.
      if (!applyEdit(editorView(), { changes: { from: at.from, to: at.to, insert: thread.replacement },
        selection: { anchor: at.from + thread.replacement.length }, scrollIntoView: true, userEvent: "input.review" })) {
        say("The editor takes no edits while the machine starts or stops. Accept it again in a moment.", "bad");
        return;
      }
      await change((r) => resolve(r, thread.id, { by: st.me, when: now(), outcome: "accepted" }), `accept a suggestion in ${thread.file}`);
      say(`Accepted: ${thread.file} changed, and saves as your own edit.`, "ok");
    } catch (err) {
      say(err.message, "bad");
    } finally {
      button.disabled = false;
    }
  }

  /** One thread's card; `text` is the open file's, read once for the whole list. */
  function card(thread, text) {
    const view = editorView();
    const here = view && text !== null && openPath() === thread.file ? locate(text, thread.anchor) : undefined;
    const line = here ? view.state.doc.lineAt(here.from).number : thread.anchor.line;
    const suggest = thread.kind === "suggestion";
    const node = el("article", { class: `rv-card${suggest ? " suggest" : ""}${st.focus === thread.id ? " on" : ""}`, dataset: { thread: thread.id } });
    const where = el("button", { type: "button", class: "rv-where", textContent: `${thread.file}:${line}`, title: "Show it in the editor" });
    where.addEventListener("click", () => { st.focus = thread.id; jump(thread); render(); mark(); });
    node.append(el("div", { class: "rv-head" }, el("span", { class: "rv-kind", textContent: suggest ? "Suggestion" : "Comment" }), where,
      gone(thread) ? el("span", { class: "rv-detached", textContent: "its file is gone", title: "The file is no longer in the project: deleted, or renamed elsewhere." })
        : here === null ? el("span", { class: "rv-detached", textContent: "its text has changed", title: "The quoted text is no longer in the file." }) : null));
    if (suggest) {
      node.append(el("div", { class: "rv-diff mono" },
        thread.anchor.quote ? el("del", { textContent: clip(thread.anchor.quote, 400) }) : null,
        el("ins", { textContent: clip(thread.replacement, 400) || "(remove it)" })));
    } else {
      node.append(el("q", { class: "rv-quote-line", textContent: clip(thread.anchor.quote) }));
    }
    const header = el("div", { class: "rv-by" }, el("b", { textContent: thread.author || "someone" }), ` ${suggest ? "suggested" : "commented"} ${ago(thread.when)}`);
    node.append(header);
    thread.messages.forEach((m, i) => {
      // The opening message is the thread author's, said in the line above.
      const opening = i === 0 && m.author === thread.author;
      node.append(el("div", { class: "rv-msg" },
        opening ? null : el("div", { class: "rv-meta" }, el("b", { textContent: m.author || "someone" }), ` ${ago(m.when)}`),
        el("div", { class: "rv-body", textContent: m.text })));
    });
    if (thread.resolved) {
      const word = { accepted: "Accepted", rejected: "Rejected", resolved: "Resolved" }[thread.resolved.outcome];
      node.append(el("div", { class: "rv-resolved", textContent: `${word} by ${thread.resolved.by || "someone"} ${ago(thread.resolved.when)}` }));
    }
    const actions = el("div", { class: "rv-actions" });
    const act = (label, fn, cls = "") => {
      const b = el("button", { type: "button", class: cls, textContent: label });
      b.addEventListener("click", async () => {
        b.disabled = true;
        try { await fn(b); } catch (err) { say(err.message, "bad"); } finally { b.disabled = false; }
      });
      actions.append(b);
    };
    if (!thread.resolved) {
      if (suggest) {
        act("Accept", (b) => accept(thread, b), "primary");
        act("Reject", () => change((r) => resolve(r, thread.id, { by: st.me, when: now(), outcome: "rejected" }), `reject a suggestion in ${thread.file}`));
      } else {
        act("Resolve", () => change((r) => resolve(r, thread.id, { by: st.me, when: now(), outcome: "resolved" }), `resolve a comment in ${thread.file}`));
      }
    } else {
      act("Reopen", () => change((r) => reopen(r, thread.id), `reopen a thread in ${thread.file}`));
    }
    if (thread.author === st.me) {
      act("Delete", () => change((r) => removeThread(r, thread.id), `delete a thread in ${thread.file}`), "quiet");
    }
    if (!thread.resolved) {
      const answer = el("textarea", { class: "rv-text", rows: 1, placeholder: "Reply...", "aria-label": "Reply",
        value: st.drafts.get(thread.id) || "" });
      answer.addEventListener("input", () => {
        if (answer.value) st.drafts.set(thread.id, answer.value); else st.drafts.delete(thread.id);
      });
      const send = el("button", { type: "button", textContent: "Reply" });
      const go = async () => {
        const typed = answer.value;
        const text = typed.trim();
        if (!text) return;
        send.disabled = true;
        // Gone before the write, or the list it draws would show it again.
        st.drafts.delete(thread.id);
        try {
          await change((r) => reply(r, thread.id, { id: newId(), author: st.me, when: now(), text }), `reply in ${thread.file}`);
        } catch (err) {
          say(err.message, "bad");
          send.disabled = false;
          if (!st.drafts.has(thread.id)) { st.drafts.set(thread.id, typed); render(); }
        }
      };
      send.addEventListener("click", go);
      answer.addEventListener("keydown", (event) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); go(); } });
      node.append(el("div", { class: "rv-reply" }, answer, send));
    }
    node.append(actions);
    return node;
  }

  function render() {
    const open = openThreads(st.review);
    const resolved = st.review.threads.filter((t) => t.resolved);
    $("reviewBadge").hidden = !open.length;
    $("reviewBadge").textContent = open.length > 99 ? "99+" : String(open.length);
    if (!isOpen()) return;
    for (const tab of $("reviewView").querySelectorAll(".review-tabs button")) {
      tab.setAttribute("aria-selected", String(tab.dataset.show === st.show));
      tab.querySelector("span").textContent = String(tab.dataset.show === "open" ? open.length : resolved.length);
    }
    const list = $("reviewList");
    // Drawn again, the list keeps where the reader was: its scroll, and the
    // reply being typed with its cursor (the text itself is st.drafts').
    const scroll = list.scrollTop;
    const active = document.activeElement;
    const typing = active && list.contains(active) && active.matches("textarea") && active.closest(".rv-card")
      ? { id: active.closest(".rv-card").dataset.thread, start: active.selectionStart, end: active.selectionEnd } : null;
    list.replaceChildren();
    const shown = st.show === "open" ? open : resolved;
    if (!st.host) list.append(el("p", { class: "rv-empty", textContent: "Review opens with the project." }));
    else if (!shown.length) {
      list.append(el("p", { class: "rv-empty", textContent: st.show === "open"
        ? "No open comments or suggestions. Select text in the editor, then Comment or Suggest in the toolbar."
        : "Nothing resolved yet." }));
    }
    // The open file's threads first, in the order they are in it; then the rest by file.
    const path = openPath();
    const order = (t) => [t.file === path ? 0 : 1, t.file, t.anchor.line];
    const sorted = shown.slice().sort((a, b) => {
      const x = order(a), y = order(b);
      return x[0] - y[0] || x[1].localeCompare(y[1]) || x[2] - y[2];
    });
    const view = editorView();
    const text = view ? view.state.doc.toString() : null;
    for (const t of sorted) list.append(card(t, text));
    list.scrollTop = scroll;
    if (typing) {
      const area = [...list.querySelectorAll(".rv-card")].find((c) => c.dataset.thread === typing.id)?.querySelector("textarea");
      if (area) { area.focus({ preventScroll: true }); area.setSelectionRange(typing.start, typing.end); }
    }
    // Brought into view when the focus moves to it, not on every redraw.
    const on = list.querySelector(".rv-card.on");
    if (on && st.scrolledTo !== st.focus) on.scrollIntoView({ block: "nearest" });
    st.scrolledTo = st.focus;
  }

  $("reviewBtn").addEventListener("click", () => setOpen(!isOpen()));
  $("reviewBack").addEventListener("click", () => setOpen(false));
  $("reviewView").addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !event.target.closest("textarea")) { event.preventDefault(); setOpen(false); }
  });
  for (const tab of $("reviewView").querySelectorAll(".review-tabs button")) {
    tab.addEventListener("click", () => { st.show = tab.dataset.show; render(); });
  }

  return {
    /** The open file changed: its threads are highlighted. */
    fileOpened() { mark(); if (isOpen()) render(); },
    close() { if (isOpen()) setOpen(false); },
    state: st
  };
}
