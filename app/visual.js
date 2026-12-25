// editor.html's Visual mode: the source drawn as a document while it is
// edited as source (src/tex/visual.js reads what to draw).
//
// Headings are set large, bold and italic text as such, an \item is its
// bullet or number, a citation, a reference or a label is a chip, and an
// \includegraphics shows the figure. The markup of each is hidden while the
// cursor is elsewhere and shown the moment the cursor (or a selection)
// touches it, so it is edited as typed; math, comments and the list
// environments' lines stay source, styled apart. Nothing here changes the
// text: undo, search, the review's anchors, the save and the branch all see
// the same source as in Code mode.
//
// A plugin's decorations may not replace a line break (CodeMirror refuses
// them from a view plugin), so a span whose markup runs over a line, a
// citation's keys on two lines, is styled and not hidden.

import { ViewPlugin, Decoration, WidgetType } from "@codemirror/view";
import { visualSpans, graphicsPaths, resolveGraphic } from "../src/tex/visual.js";

export { isVisualFile } from "../src/tex/visual.js";

class Marker extends WidgetType {
  constructor(text, list) { super(); this.text = text; this.list = list; }
  eq(other) { return other.text === this.text && other.list === this.list; }
  toDOM() {
    const el = document.createElement("span");
    el.className = `cm-vis-marker${this.list === "description" ? " cm-vis-term" : ""}`;
    el.textContent = this.text;
    return el;
  }
}

class Chip extends WidgetType {
  constructor(kind, text, title) { super(); this.kind = kind; this.text = text; this.title = title; }
  eq(other) { return other.kind === this.kind && other.text === this.text; }
  toDOM() {
    const el = document.createElement("span");
    el.className = `cm-vis-chip cm-vis-${this.kind}`;
    el.textContent = this.text;
    el.title = this.title;
    return el;
  }
}

class Figure extends WidgetType {
  constructor(name, path, preview, version) { super(); this.name = name; this.path = path; this.preview = preview; this.version = version; }
  eq(other) { return other.name === this.name && other.path === this.path && other.version === this.version; }
  toDOM() {
    const box = document.createElement("span");
    box.className = "cm-vis-figure";
    const caption = document.createElement("span");
    caption.className = "cm-vis-caption";
    if (!this.path) {
      box.classList.add("missing");
      caption.textContent = `${this.name}: not in the project`;
      box.append(caption);
      return box;
    }
    caption.textContent = this.path;
    box.title = this.path;
    box.append(caption);
    this.preview(this.path).then((url) => {
      if (!url) { caption.textContent = `${this.path} (no preview for this type)`; return; }
      const img = document.createElement("img");
      img.alt = this.path;
      img.src = url;
      box.prepend(img);
    }, (err) => { caption.textContent = `${this.path} (could not be shown: ${err.message})`; });
    return box;
  }
  // Its height changes when the image arrives; the editor measures it again.
  get estimatedHeight() { return this.path ? 160 : -1; }
}

const HIDDEN = Decoration.replace({});
const marks = new Map();
const mark = (cls) => {
  if (!marks.has(cls)) marks.set(cls, Decoration.mark({ class: cls }));
  return marks.get(cls);
};
const lines = new Map();
const line = (cls) => {
  if (!lines.has(cls)) lines.set(cls, Decoration.line({ class: cls }));
  return lines.get(cls);
};

/**
 * The extension: `active()` says whether to draw (Visual is on and the open
 * file is a LaTeX source), `files()` the project's paths and `from()` the
 * open file's, for a figure's file; `preview(path)` answers an image URL or
 * null, and `version(path)` changes when that image is no longer the file's.
 * The page dispatches an empty transaction when any of them changes.
 */
export function visualEditor({ active, files, from, preview, version = () => 0 }) {
  function build(state, spans, dirs) {
    if (!spans) return Decoration.none;
    const doc = state.doc;
    const ranges = state.selection.ranges;
    const touched = (s) => ranges.some((r) => r.from <= s.to && r.to >= s.from);
    const oneLine = (a, b) => doc.lineAt(a).number === doc.lineAt(b).number;
    const out = [];
    const add = (deco, a, b) => { if (b > a) out.push(deco.range(a, b)); };
    // Hidden, or shown faint while the cursor is in its span.
    const markup = (open, a, b) => {
      if (b <= a) return;
      if (!open && oneLine(a, b)) out.push(HIDDEN.range(a, b));
      else out.push(mark("cm-vis-markup").range(a, b));
    };
    const project = new Set(files() || []);
    for (const s of spans) {
      const open = touched(s);
      switch (s.kind) {
        case "comment": add(mark("cm-vis-comment"), s.from, s.to); break;
        case "math": add(mark("cm-vis-math"), s.from, s.to); break;
        case "env": add(mark("cm-vis-env"), s.from, s.to); break;
        case "heading":
          out.push(line(`cm-vis-h cm-vis-h${s.level}`).range(doc.lineAt(s.from).from));
          markup(open, ...s.open);
          markup(open, ...s.close);
          break;
        case "style":
          add(mark(`cm-vis-${s.style}`), s.open[1], s.close[0]);
          markup(open, ...s.open);
          markup(open, ...s.close);
          break;
        case "item":
          if (!open && oneLine(s.from, s.to)) out.push(Decoration.replace({ widget: new Marker(s.marker, s.list) }).range(s.from, s.to));
          else add(mark("cm-vis-markup"), s.from, s.to);
          break;
        case "cite": case "ref": case "label": {
          if (open || !oneLine(s.from, s.to)) { add(mark("cm-vis-source"), s.from, s.to); break; }
          const text = s.kind === "cite" ? `[${s.keys.join(", ")}]`
            : s.kind === "ref" ? (s.command === "eqref" ? `(${s.keys.join(", ")})` : s.keys.join(", "))
            : s.keys.join(", ");
          const title = `\\${s.command}{${s.keys.join(",")}}: click to edit`;
          out.push(Decoration.replace({ widget: new Chip(s.kind, text, title) }).range(s.from, s.to));
          break;
        }
        case "figure": {
          if (open || !oneLine(s.from, s.to)) { add(mark("cm-vis-source"), s.from, s.to); break; }
          const path = resolveGraphic(s.name, project, { dirs, from: from() || "" });
          out.push(Decoration.replace({ widget: new Figure(s.name, path, preview, version(path)) }).range(s.from, s.to));
          break;
        }
      }
    }
    return Decoration.set(out, true);
  }

  return ViewPlugin.fromClass(class {
    constructor(view) {
      this.on = active();
      this.read(view.state);
      this.decorations = build(view.state, this.spans, this.dirs);
    }
    read(state) {
      if (!this.on) { this.spans = null; return; }
      const text = state.doc.toString();
      this.spans = visualSpans(text);
      this.dirs = graphicsPaths(text);
    }
    update(update) {
      const on = active();
      if (on !== this.on || update.docChanged) {
        this.on = on;
        this.read(update.state);
      } else if (!update.selectionSet && !update.transactions.length) {
        return;
      }
      this.decorations = build(update.state, this.spans, this.dirs);
    }
  }, { decorations: (plugin) => plugin.decorations });
}
