// A document's preamble dumped as a format in the tab, as the machine does
// (preamble.js), for BusyTeX's pdfTeX.
//
// Every engine run reads the preamble again, and for a short document it is
// most of the run: a page of TikZ, pgfplots and tcolorbox took 1.2 s a run,
// 0.4 s with its preamble loaded from a format; a 13-page IEEE paper 2.7 s
// and 2.1 s (headless Chrome). The dump is a run of its own, 1.4-1.8 s, so
// it is made between compiles, while nobody waits.
//
// Not every preamble survives a dump, and it does not always say so. The
// journal sample's fails every run that loads it; the ETSII thesis's gave
// 39 pages where the sources give 38, with no error. So a format is used
// only after it has been checked on this very document: the last compile's
// final run read the files it wrote back (its fixed point), so the same run
// made again with the format must leave the same files and the same PDF:
// object for object, its dates, ID and font labels apart (samePdf()). One
// that does not is refused for that preamble. That also catches what a
// preamble writes into the PDF while it is read, which a format does not
// keep: it is in the PDF whether the document uses it or not, so the count
// of objects differs before a page could lack one. What
// it was dumped from is then compared at every run -- the preamble's text,
// every project file the dump read, and the project's list of files, since a
// preamble may ask whether one exists -- and an error in a run that used it
// is run again without it, so an error shown is always the document's.
//
// The commonest such preambles are pgf's: a shading is written the moment it
// is declared, and TikZ's fadings library and tcolorbox's skins declare
// twelve (24 objects), so no document with tcolorbox[most] had a format. Those
// declarations are held back from the dump and made by the run that loads it
// (preamble.js HOLD). Measured in headless Chrome: a tcolorbox page's run 877 -> 415 ms,
// a page of TikZ, pgfplots, tcolorbox and hyperref 2.1 -> 0.6 s.
//
// A run that uses what the format lost does not fail in words: it reads past
// the engine's memory, and the engine is no good after. A trial that crashes
// refuses the preamble, and whoever asked for it takes a new engine
// (busytex-runs.js); before, the next compile was the one that failed.
//
// A document whose runs are long is left alone: its preamble is a small part
// of them, and the check is a run nobody asked for.

import { preambleOf, formatEligible, localInputs, HOLD } from "./preamble.js";
import { filesState, sameFiles } from "./busytex-runs.js";

export const FORMAT_FOLDER = "/tmp/rrd-format";

/** A run longer than this has little to gain from a format, and its check is as long again. */
export const FORMAT_MAX_RUN_MS = 5000;

/**
 * Whether two PDFs of pdfTeX's are the same document: the same objects, by
 * number, with the same content once decompressed. Not compared, since
 * neither shows on a page: the dates and the ID; the numbers pdfTeX labels
 * fonts with (/F45 where the other says /F72, told apart by the order they
 * appear in); and a colour set again to what it was just set to.
 */
export async function samePdf(a, b) {
  if (!a || !b || !a.length || !b.length) return false;
  const [x, y] = await Promise.all([a, b].map(pdfObjects));
  if (!x || !y || x.size !== y.size) return false;
  for (const [number, text] of x) if (y.get(number) !== text) return false;
  return true;
}

/** A pdfTeX PDF's objects as samePdf() compares them, by number; null for a file it cannot read. */
export async function pdfObjects(bytes) {
  const file = latin1(bytes);
  const objects = new Map();
  const labels = new Map();
  const plain = (text) => text
    .replace(/\/F(\d+)\b/g, (_, n) => { if (!labels.has(n)) labels.set(n, labels.size); return `/F#${labels.get(n)}`; })
    .replace(/(^|\n)([^\n]+ rg [^\n]+ RG|[^\n]+ g [^\n]+ G) ?(?:\n\2 ?(?=\n))+/g, "$1$2")
    .replace(/\/(CreationDate|ModDate) ?\([^)]*\)/g, "/$1");
  const start = /(\d+) 0 obj\b/g;
  let found;
  while ((found = start.exec(file))) {
    const number = Number(found[1]);
    const from = start.lastIndex;
    const end = file.indexOf("endobj", from);
    if (end < 0) return null;
    const at = file.slice(from, end).search(/\bstream\r?\n/);
    if (at < 0) { objects.set(number, plain(file.slice(from, end))); start.lastIndex = end; continue; }
    const head = file.slice(from, from + at);
    const length = Number((/\/Length (\d+)/.exec(head) || [])[1]);
    const data = from + at + (file[from + at + 6] === "\r" ? 8 : 7);
    // Past the stream's own bytes, which may hold any word this looks for.
    start.lastIndex = data + length;
    if (!Number.isFinite(length)) return null;
    if (/\/Type ?\/XRef/.test(head)) continue;
    let body = bytes.subarray(data, data + length);
    if (/\/Filter ?\/FlateDecode/.test(head)) {
      try { body = await inflate(body); } catch { return null; }
    }
    const text = latin1(body);
    if (/\/Type ?\/ObjStm/.test(head)) {
      const first = Number((/\/First (\d+)/.exec(head) || [])[1]);
      const index = text.slice(0, first).trim().split(/\s+/).map(Number);
      for (let i = 0; i < index.length; i += 2) {
        objects.set(index[i], plain(text.slice(first + index[i + 1], i + 3 < index.length ? first + index[i + 3] : undefined)));
      }
      continue;
    }
    // A page's own content is text; a font's or an image's is not touched.
    const binary = /\/Length1|\/Subtype ?\/(?:Image|Type1C|CIDFontType0C|OpenType)/.test(head);
    objects.set(number, plain(head.replace(/\/Length \d+ */, "")) + (binary ? text : plain(text)));
  }
  return objects.size ? objects : null;
}

function latin1(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 32768) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
  return out;
}

async function inflate(bytes) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"))).arrayBuffer());
}

export class TabFormats {
  constructor({ maxRunMs = FORMAT_MAX_RUN_MS, now = () => performance.now() } = {}) {
    this.maxRunMs = maxRunMs;
    this.now = now;
    this.current = null;
    this.refused = new Set();
  }

  /**
   * The run's command with this document's format in place of the stock one,
   * or null when there is none it can use.
   */
  commandWith(FS, root, cmd, names) {
    const format = this.current;
    if (!format || cmd[0] !== "pdflatex") return null;
    const at = cmd.indexOf("--fmt");
    if (at < 0 || !cmd.includes(`${format.job}.tex`)) return null;
    try {
      if (!FS.analyzePath(format.path).exists || format.names !== listed(names)) return null;
      if (preambleOf(FS.readFile(`${root}/${format.job}.tex`, { encoding: "utf8" })) !== format.preamble) return null;
      for (const [path, bytes] of format.inputs) if (!sameBytes(FS.readFile(`${root}/${path}`), bytes)) return null;
    } catch {
      return null;
    }
    return cmd.map((arg, i) => (i === at + 1 ? format.path : arg));
  }

  /** The format made a run fail that works without it. */
  refuse() {
    if (this.current) this.refused.add(this.current.preamble);
    this.current = null;
  }

  /**
   * Dump the last compile's preamble and check the format on it (header).
   * `last` is that compile as busytex-runs.js saw it: its final run's
   * command, state and time, and the names of the project's own files.
   * `crashed` says the engine is not to be used again.
   * @returns {Promise<{state: "ready"|"refused"|"skipped", reason?: string, ms: number, saves?: number, crashed?: boolean}>}
   */
  async prepare(pipeline, runCmd, last) {
    const started = this.now();
    const answer = (state, reason, more = {}) => ({ state, reason, ms: Math.round(this.now() - started), ...more });
    if (!last || last.cmd[0] !== "pdflatex" || last.exitCode !== 0 || !sameFiles(last.before, last.after)) return answer("skipped", "no settled pdfLaTeX run");
    if (/^! /m.test(last.log)) return answer("skipped", "the document has errors");
    if (last.ms > this.maxRunMs) return answer("skipped", "its runs are long");
    const job = String(last.cmd.find((arg) => /\.tex$/.test(arg)) || "").replace(/\.tex$/, "");
    const Module = await pipeline.Module;
    if (!Module || !formatEligible({ job, compiler: "pdflatex" })) return answer("skipped", "not a job a format is made for");
    const { FS } = Module;
    const root = pipeline.project_dir;
    let preamble;
    try { preamble = preambleOf(FS.readFile(`${root}/${job}.tex`, { encoding: "utf8" })); } catch { preamble = null; }
    if (!preamble) return answer("skipped", "no preamble");
    if (this.refused.has(preamble)) return answer("skipped", "refused before");
    if (this.current && this.commandWith(FS, root, last.cmd, last.names)) return answer("skipped", "ready already");

    this.current = null;
    try {
      return await this._try(pipeline, Module, runCmd, last, { job, root, preamble, answer });
    } catch (err) {
      this.refused.add(preamble);
      return answer("refused", `the engine stopped: ${(err && err.message) || err}`, { crashed: true });
    }
  }

  /** The dump and its check (prepare()). */
  async _try(pipeline, Module, runCmd, last, { job, root, preamble, answer }) {
    const { FS } = Module;
    // The heap as the pipeline leaves it between runs: what _run_cmd restores.
    const header = Uint8Array.from(Module.HEAPU8.slice(0, pipeline.mem_header_size));
    const run = (cmd, folder) => runCmd.call(pipeline, Module, FS, cmd, pipeline.error_messages_fatal || [], "silent",
      `${folder}${job}.log`, "", `${folder}${job}.aux`, "", header, []);
    if (!FS.analyzePath(FORMAT_FOLDER).exists) FS.mkdir(FORMAT_FOLDER);
    for (const name of FS.readdir(FORMAT_FOLDER)) if (name !== "." && name !== "..") FS.unlink(`${FORMAT_FOLDER}/${name}`);
    const stock = last.cmd[last.cmd.indexOf("--fmt") + 1];
    // Under the document's own name: a preamble that writes \jobname into a
    // macro keeps it.
    FS.writeFile(`${FORMAT_FOLDER}/hold.tex`, HOLD);
    run(["pdflatex", "-ini", "-interaction=nonstopmode", "-recorder", `-jobname=${job}`, `-output-directory=${FORMAT_FOLDER}`,
      `&${stock.replace(/\.fmt$/, "")}`, "\\input", `${FORMAT_FOLDER}/hold.tex`, "\\input", "mylatexformat.ltx", `${job}.tex`], `${FORMAT_FOLDER}/`);
    const path = `${FORMAT_FOLDER}/${job}.fmt`;
    const refused = (reason) => {
      this.refused.add(preamble);
      try { FS.unlink(path); } catch { /* none was written */ }
      return answer("refused", reason);
    };
    if (!FS.analyzePath(path).exists) return refused("it could not be dumped");
    const inputs = new Map();
    const fls = FS.readFile(`${FORMAT_FOLDER}/${job}.fls`, { encoding: "utf8" }).replaceAll(`INPUT ${root}/`, "INPUT ");
    for (const input of localInputs(fls)) {
      if (input === `${job}.tex`) continue;
      try { inputs.set(input, FS.readFile(`${root}/${input}`)); } catch { return refused(`${input} could not be read again`); }
    }

    // The check: the last run again, with the format.
    const pdfPath = `${root}/${job}.pdf`;
    const pdf = FS.readFile(pdfPath);
    const before = filesState(FS, root, last.after);
    const format = { job, path, preamble, inputs, names: listed(last.names) };
    const at = this.now();
    const result = run(last.cmd.map((arg) => (arg === stock ? path : arg)), "");
    const ms = this.now() - at;
    const made = FS.analyzePath(pdfPath).exists ? FS.readFile(pdfPath) : null;
    FS.writeFile(pdfPath, pdf);
    const same = result && !/^! /m.test(String(result.log)) && sameFiles(before, filesState(FS, root, before)) && await samePdf(pdf, made);
    if (!same) return refused("a run that loads it does not make the same PDF");
    if (ms > last.ms * 0.9) return refused("it saves no time");
    this.current = format;
    return answer("ready", undefined, { saves: Math.round(last.ms - ms) });
  }
}

function listed(names) { return [...(names || [])].sort().join("\n"); }

function sameBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
