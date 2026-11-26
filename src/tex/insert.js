// What the editor page's Insert menu puts into a document (app/editor.html).
//
// Overleaf's toolbar inserts a figure, a table, a list, math, a reference or
// a citation where the cursor is, around whatever is selected. Each insertion
// here is the text to put in place of the selection and the part of it to
// select afterwards: the placeholder a writer types over next (a caption, a
// label key, a file name), or the place inside the braces when there is
// nothing to type over. Kept apart from the page so the text is checked
// without a browser; Bold and Italic are not here, they are assist.js's
// toggleWrap(), which the editor's own Ctrl+B and Ctrl+I use.

/**
 * @typedef {Object} Insertion
 * @property {string} text what replaces the selection
 * @property {number} from where the selection starts afterwards, as an offset into `text`
 * @property {number} to where it ends
 */

/** A placeholder selected inside `text`, or the cursor at `at` when there is none. */
function pick(text, placeholder, at = text.length) {
  const i = placeholder ? text.indexOf(placeholder) : -1;
  return i === -1 ? { text, from: at, to: at } : { text, from: i, to: i + placeholder.length };
}

/** The selection as list items: one per non-empty line, or one empty item. */
function items(selected) {
  const lines = selected.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines.map((l) => `  \\item ${l}`).join("\n") : "  \\item ";
}

export const INSERTIONS = {
  inlineMath: "Inline math",
  displayMath: "Display math",
  equation: "Numbered equation",
  figure: "Figure",
  table: "Table",
  itemize: "Bulleted list",
  enumerate: "Numbered list",
  ref: "Cross-reference",
  cite: "Citation",
  footnote: "Footnote",
  href: "Link"
};

/**
 * @param {keyof typeof INSERTIONS} kind
 * @param {string} selected the selected text, "" for a cursor
 * @param {Object} [options]
 * @param {boolean} [options.lineStart] the selection starts a line; a block
 *   insertion that does not gets a line break in front, so an environment
 *   never begins mid-sentence
 * @returns {Insertion}
 */
export function insertion(kind, selected = "", { lineStart = true } = {}) {
  const block = (text, placeholder, at) => {
    const lead = lineStart ? "" : "\n";
    return pick(lead + text, placeholder, at === undefined ? undefined : at + lead.length);
  };
  switch (kind) {
    case "inlineMath":
      return { text: `$${selected}$`, from: 1, to: 1 + selected.length };
    case "displayMath": {
      const text = `\\[\n  ${selected}\n\\]\n`;
      return block(text, null, 5 + selected.length);
    }
    case "equation": {
      const text = `\\begin{equation}\n  ${selected}\n  \\label{eq:label}\n\\end{equation}\n`;
      return selected ? block(text, "eq:label") : block(text, null, "\\begin{equation}\n  ".length);
    }
    case "figure": {
      const file = selected || "image";
      return block(
        "\\begin{figure}[h]\n  \\centering\n" +
        `  \\includegraphics[width=0.8\\linewidth]{${file}}\n` +
        "  \\caption{Caption}\n  \\label{fig:label}\n\\end{figure}\n",
        selected ? "Caption" : "image");
    }
    case "table":
      return block(
        "\\begin{table}[h]\n  \\centering\n  \\begin{tabular}{ccc}\n" +
        "    A & B & C \\\\\n    1 & 2 & 3 \\\\\n  \\end{tabular}\n" +
        `  \\caption{${selected || "Caption"}}\n  \\label{tab:label}\n\\end{table}\n`,
        selected ? "tab:label" : "Caption");
    case "itemize":
    case "enumerate": {
      const body = items(selected);
      const text = `\\begin{${kind}}\n${body}\n\\end{${kind}}\n`;
      return block(text, null, `\\begin{${kind}}\n`.length + body.length);
    }
    case "ref":
      return selected ? { text: `\\ref{${selected}}`, from: 5, to: 5 + selected.length }
                      : { text: "\\ref{}", from: 5, to: 5 };
    case "cite":
      return selected ? { text: `\\cite{${selected}}`, from: 6, to: 6 + selected.length }
                      : { text: "\\cite{}", from: 6, to: 6 };
    case "footnote":
      return { text: `\\footnote{${selected}}`, from: 10, to: 10 + selected.length };
    case "href":
      return pick(`\\href{https://}{${selected || "text"}}`, "https://");
    default:
      throw new Error(`nothing to insert called ${kind}`);
  }
}

/** The Format menu's heading levels, Overleaf's "Normal text" aside. */
export const HEADINGS = {
  section: "Section",
  subsection: "Subsection",
  subsubsection: "Subsubsection",
  paragraph: "Paragraph"
};

/** The Format menu's text styles, each a one-argument command toggleWrap() applies. */
export const STYLES = {
  textbf: "Bold",
  textit: "Italic",
  emph: "Emphasis",
  underline: "Underline",
  texttt: "Monospace"
};
