// Cross-document numbers: the xref-*.tex files a document's \Sref and \Mref read.
//
// A pointer into another document cannot be fixed by running pdflatex again.
// \Sref{label} reads a control sequence named xr@S@label and \Mref reads
// xr@M@label, and nothing in the compiled document's own .aux defines them --
// the other document's .aux does, because that is where its labels and their
// printed numbers are written. The manuscript's build turns one into the other
// with a step it calls xref.mjs; this module does the same work, from the
// label file a compile just left on the disk.
//
// Which files to write is not a setting. A document that wants another
// document's numbers says so in its own source: an \InputIfFileExists{xref-N.tex}
// names the file, and the xr@P@#1 that the \@ifundefined beside it tests names
// the namespace -- in both texs/rrd documents the prefix line sits immediately
// before the input line, so a document reading two foreign documents still
// pairs each name with its own namespace. A few consequences fall out:
//
//   - Compiling <doc> refreshes exactly the xref files whose readers exist in
//     the project. A project that never mentions xref is untouched.
//   - The main text is called "main" in the supplement but lives in
//     repo-as-root-disk.tex, so a probe that names no file is resolved to the
//     one document that points back at the compiled one -- the pair is mutual,
//     and that is the only asymmetry in it.
//   - An empty set of labels writes nothing rather than clobbering a good file
//     with an empty one; the compile that produced no aux (a fatal error) has
//     nothing to say to another document.
//
// The output shape is the one generated/results.tex already uses -- one
// \expandafter\def\csname per key -- so the file is text a diff can carry.

/** A label name or probe name that can be a file name and a control sequence. */
const SAFE_NAME = /^[A-Za-z0-9_-]+$/;

/**
 * Every label in a .aux, name to printed number.
 *
 * `\newlabel{name}{{number}{page}...}` is the shape; hyperref appends a title,
 * an anchor and a caption to the same first group. Only the number is wanted,
 * and it is the first balanced group inside the value, because a title group
 * can itself contain braces (a generated table's caption carries macros).
 * A repeated name keeps its last value, which is what a second \label would
 * make LaTeX print.
 *
 * @param {string} text
 * @returns {Map<string, string>}
 */
export function labelsFromAux(text) {
  const labels = new Map();
  const marker = "\\newlabel{";
  let at = 0;
  while ((at = text.indexOf(marker, at)) !== -1) {
    let i = at + marker.length;
    let name = "";
    while (i < text.length && text[i] !== "}") name += text[i++];
    if (i >= text.length) break;
    i++;
    at = i;
    if (text[i] !== "{") continue;      // no braced value
    i++;
    if (text[i] !== "{") continue;      // the value's first group is the number
    i++;
    let depth = 1;
    let value = "";
    while (i < text.length && depth > 0) {
      const ch = text[i];
      // A number group never spans a line; a newline here means the block was
      // cut off mid-write, and the value ends where the line did.
      if (ch === "\n") break;
      if (ch === "\\") { value += text[i] + (text[i + 1] ?? ""); i += 2; continue; }
      if (ch === "{") depth++;
      else if (ch === "}") { depth--; if (!depth) break; }
      value += ch;
      i++;
    }
    labels.set(name, value);
  }
  return labels;
}

/**
 * The xref file's text: one definition per label, under the reader's prefix.
 *
 * @param {Map<string, string>} labels from labelsFromAux
 * @param {string} prefix the namespace the reading document tests, e.g. "S"
 * @param {string} note the header's provenance line, without the leading %
 * @returns {string}
 */
export function xrefFile(labels, prefix, note) {
  if (!SAFE_NAME.test(prefix || "")) throw new Error(`not a namespace: ${JSON.stringify(prefix)}`);
  const lines = [`% ${note}. Do not edit by hand.`];
  for (const [name, value] of labels) {
    // In a \def body a literal # is doubled and a % would comment the line out.
    lines.push(
      `\\expandafter\\def\\csname xr@${prefix}@${name}\\endcsname{` +
      value.replace(/#/g, "##").replace(/%/g, "\\%") + `}`
    );
  }
  return lines.join("\n") + "\n";
}

/**
 * What a document's source says about foreign documents: each probe in
 * \InputIfFileExists order, carrying the namespace of the \@ifundefined that
 * precedes it -- the macro the file's definitions are meant to feed.
 *
 * @param {string} text a document's .tex source
 * @returns {Array<{probe: string, prefix: string|null}>}
 */
export function references(text) {
  const found = [];
  const pattern = /xr@([A-Za-z0-9]+)@#1|\\InputIfFileExists\s*\{xref-([A-Za-z0-9_-]+)\.tex\}/g;
  let prefix = null;
  for (const match of text.matchAll(pattern)) {
    if (match[1] !== undefined) prefix = match[1];
    else found.push({ probe: match[2], prefix });
  }
  return found;
}

/**
 * The xref files a compile of `job` should write: every file in the project
 * whose reader exists and whose content would come from this document.
 *
 * @param {Array<{name: string, text: string}>} sources the project's root .tex files
 * @param {string} job the compiled document, without .tex
 * @returns {Array<{file: string, prefix: string, reader: string}>}
 */
export function targets(sources, job) {
  const names = new Set(sources.map((s) => s.name));
  const self = sources.find((s) => s.name === job);
  const selfProbes = self ? references(self.text).map((r) => r.probe) : [];
  const out = [];
  const seen = new Set();
  for (const source of sources) {
    if (source.name === job) continue;
    for (const ref of references(source.text)) {
      const pointsHere = ref.probe === job ||
        (!names.has(ref.probe) && selfProbes.includes(source.name));
      if (!pointsHere || !ref.prefix) continue;
      const file = `xref-${ref.probe}.tex`;
      if (seen.has(file)) continue;
      seen.add(file);
      out.push({ file, prefix: ref.prefix, reader: source.name });
    }
  }
  return out;
}

/**
 * The documents whose labels `job` needs before it can be right, as the
 * probes it reads that name a file -- or, resolving "main", the document that
 * points back at it.
 *
 * @param {Array<{name: string, text: string}>} sources the project's root .tex files
 * @param {string} job the compiled document, without .tex
 * @returns {Array<{job: string, file: string}>}
 */
export function dependencies(sources, job) {
  const self = sources.find((s) => s.name === job);
  if (!self) return [];
  const names = new Set(sources.map((s) => s.name));
  const out = [];
  const seen = new Set();
  for (const ref of references(self.text)) {
    let dependency = null;
    if (names.has(ref.probe)) {
      dependency = ref.probe;
    } else {
      // A probe naming no file is the pair's other document, identified by the
      // fact that it points back at this one.
      const back = sources.filter(
        (s) => s.name !== job && references(s.text).some((r) => r.probe === job)
      );
      if (back.length === 1) dependency = back[0].name;
    }
    if (dependency === job || !dependency || seen.has(dependency)) continue;
    seen.add(dependency);
    out.push({ job: dependency, file: `xref-${ref.probe}.tex` });
  }
  return out;
}
