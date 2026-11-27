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
 * The document whose labels a reader's probe stands for, or null.
 *
 * The candidates are the document the probe names, if there is one, and the
 * documents that point back at the reader. One candidate is the answer. When
 * there are more, the reader's own source decides: the keys it asks for
 * through the namespace's macro (\Mref{sec:loop} reads xr@M@sec:loop) are
 * labels some candidate defines, and the candidate that defines the most of
 * them is the one. Names alone got it wrong: beside the texs/rrd pair, a
 * project's main.tex -- the starter a new project begins with, or a document
 * of the user's own -- took the supplement's "main", the supplement was
 * built against labels it never asks for, the main text's compile wrote it
 * nothing, and every \Mref printed ??. With no key to go by (a macro this
 * cannot read, labels only in files a document reads in), the document the
 * probe names wins, then a document that points back and has labels, as
 * before. Both directions of the scheme ask this one question (targets(),
 * dependencies()), so what a compile writes is what its reader waits for.
 */
function resolve(sources, reader, probe) {
  const named = sources.find((s) => s.name === probe && s.name !== reader);
  const back = sources.filter((s) => s.name !== reader && references(s.text).some((r) => r.probe === reader));
  const candidates = [...new Set([named, ...back].filter(Boolean))];
  if (candidates.length <= 1) return candidates.length ? candidates[0].name : null;
  const self = sources.find((s) => s.name === reader);
  const ref = references(self.text).find((r) => r.probe === probe);
  const wanted = requestedKeys(self.text, ref && ref.prefix);
  if (wanted.size) {
    const scored = candidates.map((c) => ({ c, n: [...definedLabels(c.text)].filter((key) => wanted.has(key)).length }));
    const best = Math.max(...scored.map((s) => s.n));
    const top = scored.filter((s) => s.n === best).map((s) => s.c);
    if (best > 0) return (top.includes(named) ? named : top[0]).name;
  }
  if (named && (back.length !== 1 || carriesLabels(named.text))) return named.name;
  return back.length === 1 ? back[0].name : null;
}

/** A source without its comments: a % not escaped ends the line's code. */
function code(text) {
  return String(text).split("\n").map((line) => line.replace(/(^|[^\\])%.*$/, "$1")).join("\n");
}

/** Whether a source can define labels: its own \label, or a file it reads in. */
function carriesLabels(text) {
  return /\\(label|input|include|subfile|import|subimport)\b/.test(code(text));
}

/** The labels a source defines itself. */
function definedLabels(text) {
  return new Set([...code(text).matchAll(/\\label\s*\{([^}]+)\}/g)].map((m) => m[1].trim()));
}

/**
 * The keys a source asks for through a namespace: the macros whose
 * definition reads xr@<prefix>@#1 (\newcommand{\Mref}[1]{...xr@M@#1...},
 * one line, as both texs/rrd documents write it), and every argument the
 * source hands them.
 */
function requestedKeys(text, prefix) {
  const keys = new Set();
  if (!prefix || !SAFE_NAME.test(prefix)) return keys;
  const source = code(text);
  const definition = new RegExp(
    `\\\\(?:(?:re)?newcommand|providecommand|DeclareRobustCommand)\\*?\\s*\\{?\\\\([A-Za-z]+)\\}?[^\\n]*xr@${prefix}@#1|` +
    `\\\\def\\s*\\\\([A-Za-z]+)[^\\n]*xr@${prefix}@#1`, "g");
  for (const match of source.matchAll(definition)) {
    const macro = match[1] || match[2];
    for (const use of source.matchAll(new RegExp(`\\\\${macro}\\s*\\{([^}]+)\\}`, "g"))) keys.add(use[1].trim());
  }
  return keys;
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
  const out = [];
  const seen = new Set();
  for (const source of sources) {
    if (source.name === job) continue;
    for (const ref of references(source.text)) {
      if (!ref.prefix || resolve(sources, source.name, ref.probe) !== job) continue;
      const file = `xref-${ref.probe}.tex`;
      if (seen.has(file)) continue;
      seen.add(file);
      out.push({ file, prefix: ref.prefix, reader: source.name });
    }
  }
  return out;
}

/**
 * The documents whose labels `job` needs before it can be right: what each
 * of its probes resolves to (resolve()).
 *
 * @param {Array<{name: string, text: string}>} sources the project's root .tex files
 * @param {string} job the compiled document, without .tex
 * @returns {Array<{job: string, file: string}>}
 */
export function dependencies(sources, job) {
  const self = sources.find((s) => s.name === job);
  if (!self) return [];
  const out = [];
  const seen = new Set();
  for (const ref of references(self.text)) {
    const dependency = resolve(sources, job, ref.probe);
    if (!dependency || seen.has(dependency)) continue;
    seen.add(dependency);
    out.push({ job: dependency, file: `xref-${ref.probe}.tex` });
  }
  return out;
}

/**
 * What a compile of `job` outside the machine needs first: each document
 * whose labels it reads, the xref file to make from that document's .aux,
 * and the namespace the file defines (the reader's own, as targets() writes
 * it). GitHub's runner and BusyTeX keep no xref files between compiles and
 * have no file times to judge one by, so each compiles the document named
 * here, from the same sources, and makes the file for this compile alone.
 * One level deep, as the machine chain: the other document's own pointers
 * do not move its labels' numbers.
 *
 * @param {Array<{name: string, text: string}>} sources the project's root .tex files
 * @param {string} job the compiled document, without .tex
 * @returns {Array<{job: string, file: string, prefix: string}>}
 */
export function plan(sources, job) {
  const self = sources.find((s) => s.name === job);
  if (!self) return [];
  const out = [];
  const seen = new Set();
  for (const ref of references(self.text)) {
    if (!ref.prefix || !SAFE_NAME.test(ref.probe)) continue;
    const dependency = resolve(sources, job, ref.probe);
    const file = `xref-${ref.probe}.tex`;
    if (!dependency || !SAFE_NAME.test(dependency) || seen.has(file)) continue;
    seen.add(file);
    out.push({ job: dependency, file, prefix: ref.prefix });
  }
  return out;
}
