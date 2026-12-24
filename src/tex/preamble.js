// A document's preamble, dumped once as a format and loaded on every later pass.
//
// Most of a pass over a real paper is not the paper. Measured on fqdoa (13
// pages, IEEEtran, microtype) in the TeX image, warm, one pass: 121.0 s
// whole, 32.0 s for the preamble alone over an empty body. mylatexformat --
// already in the image's texmf-dist -- dumps everything up to
// \begin{document} into a .fmt (38.7 s once, 6 MB), and a pass that loads it
// skips the preamble: 87.5-92.2 s, the same 13 pages, the PDF 18 bytes apart
// (its date and ID). Every pass of every compile after the dump saves the
// preamble's share again.
//
// Three rules keep that from ever being wrong or slower:
//
// - Only pdflatex and latex. XeTeX cannot put fontspec's native fonts into a
//   format, and LuaTeX's formats are a different story; those engines compile
//   as before.
// - The format is only used while it is the document's: the preamble's text
//   and the compiler are what it was built from, and every project file the
//   dump read (its -recorder list, local paths only -- a macros file the
//   preamble \input s, a class the project ships) still has the size and
//   mtime it had. Anything else and the compile runs without it.
// - It lives in memory: a tmpfs over the chroot's /run, never the disk, so it
//   never rides a sync -- 6 MB of chunks a machine sync would otherwise upload
//   every time a preamble changes.
//
// The page builds it in the background after a compile, the way it warms the
// engine after boot, so no compile waits for a dump; a compile that finds a
// usable one passes it as `format`, and compile.js reruns a pass without it if
// the format is what made the pass fail.
//
// The document's own .tex is not one of the inputs checked: the dump reads it
// only up to \begin{document}, and that text is compared as text. Checked by
// size and mtime with the rest, it made every save of the document -- every
// edit of its body -- refuse the format, and the dump was not redone because
// the preamble had not changed: the format served only a recompile with no
// edit at all.
//
// Two more measured costs. The tmpfs keeps formats uncompressed: a TeX
// format is gzip, and on the guest inflating the stock pdflatex.fmt (2.1 MB
// into 7.7 MB) was a third of a pass's start-up -- `pdflatex '\stop'` took
// 1.16 s from the stock format and 0.83 s from an uncompressed copy (best of
// five). TeX reads either: web2c opens formats through zlib's gzread, which
// passes uncompressed bytes through. So the stock format is copied
// uncompressed once a session (plainBase()), and a dump is stored
// uncompressed beside its gzip, which is what the browser keeps.
//
// And a session no longer starts without one: a dump a compile has loaded
// cleanly, and that took long enough to be worth bringing back, is kept in
// the browser (formatStore(), IndexedDB) and restored into the tmpfs by the
// first compile that can use it (restoreFormat()), once every file the dump
// read -- the distribution's included, the engine and the base format with
// them -- still has the size and mtime it had (filesSignature()), so a
// package installed or replaced since is a dump redone, not a stale one. Not
// every preamble survives a dump: one whose packages open a pdfTeX colour
// stack (the journal sample's) dumps fine and then fails every pass that
// loads it with "Unknown color stack number 1", since the stack is made at
// run time and not saved -- the gzip and the uncompressed copy alike. So a
// format is kept only after it worked, and a refusal is kept too, or every
// session would dump, restore and fail it again.

import { MOUNTPOINT, rc } from "../guest/fs.js";
import { inside } from "../guest/alpine.js";
import { readDiskFile, writeDiskFile, scriptOutput, quote } from "./files.js";
import { gunzip } from "./archive.js";
import { MAX_LINE_BYTES } from "../guest/runner.js";

/**
 * What a preamble does to the PDF rather than to TeX's memory, held back while
 * it is dumped and done by the run that loads the format, where the body
 * starts (mylatexformat's own list for \openout, \MYLATEX@opens). TeX that the
 * dump reads before the preamble, in the tab (busytex-format.js) and on the
 * machine (buildFormat()); both parts wait for the package they are about.
 *
 * pgf writes a shading into the PDF the moment it is declared, and TikZ's
 * fadings library and tcolorbox's skins declare twelve. A format keeps their
 * numbers and not what they number, and pdfTeX crashes at the first one used:
 * on the machine that was exit code 139, a PDF of 208 bytes, no error in the
 * log. A fading is a box, which a format does keep, but one that is only a
 * held shading waits with it. A shading with colours of its user's own ([...]
 * in its declaration) is made when it is used, and is left alone.
 *
 * What a declaration comes to can change between the two moments: a colour or
 * a length redefined later in the preamble. So each is worked out where it
 * was declared and again where it is made, and any difference is an error,
 * which both engines answer by running without the format.
 *
 * pdfcol's colour stacks, which a breakable tcolorbox sets its text's colour
 * with: pdfTeX numbers them from 1 in every run and a format keeps the number
 * alone, "unknown color stack number 1" at the first use. Each is opened
 * again, and must get the number it had: with another package's stack before
 * it, that stack's own number would now be this one's, with nothing said.
 */
export const HOLD = String.raw`\makeatletter
\def\rrd@hold#1{\g@addto@macro\MYLATEX@opens{#1}}
\def\rrd@ifempty#1{\if\relax\detokenize{#1}\relax\expandafter\@firstoftwo\else\expandafter\@secondoftwo\fi}
\def\rrd@changed{\errmessage{The preamble's format cannot be used: something in it changed after it was declared}}
\def\rrd@shading#1#2#3{\begingroup#1\endgroup
  \global\expandafter\let\csname rrd@held@#2\endcsname\rrd@now
  \rrd@hold{\rrd@make{#1}{#2}{#3}}}
\def\rrd@make#1#2#3{\begingroup#1\endgroup
  \expandafter\ifx\csname rrd@held@#2\endcsname\rrd@now\else\rrd@changed\fi#3}
\def\rrd@colours{\pgf@shading@device|\pgf@pdfparseddomain|\pgf@pdfparsedfunction|}
\def\rrd@length#1#2{\pgf@parsefunc{#2}\pgfmathparse{#1}\xdef\rrd@now{\rrd@colours\pgfmathresult}}
\def\rrd@centre#1#2{\pgf@parsefunc{#2}\pgf@process{#1}\xdef\rrd@now{\rrd@colours\the\pgf@x,\the\pgf@y}}
\def\rrd@function#1#2#3#4{\pgf@process{#1}\edef\rrd@from{\the\pgf@x,\the\pgf@y}\pgf@process{#2}%
  \edef\rrd@to{\the\pgf@x,\the\pgf@y}#3\xdef\rrd@now{\pgf@shading@device|\rrd@from|\rrd@to|#4}}
\def\rrd@rest{\rrd@stop\pgfuseshading{}}
\long\def\rrd@simple#1\pgfuseshading#2#3\rrd@end{\def\rrd@tail{#3}\rrd@ifempty{#1}%
  {\ifx\rrd@tail\rrd@rest\ifcsname rrd@held@#2\endcsname\rrd@simpletrue\fi\fi}{}}
\newif\ifrrd@simple
\def\rrd@pgf{%
  \let\rrd@horizontal\pgf@declarehorizontalshading
  \let\rrd@vertical\pgf@declareverticalshading
  \let\rrd@radial\pgf@declareradialshading
  \let\rrd@functional\pgf@declarefunctionalshading
  \let\rrd@fading\pgfdeclarefading
  \rrd@hold{%
    \let\pgf@declarehorizontalshading\rrd@horizontal
    \let\pgf@declareverticalshading\rrd@vertical
    \let\pgf@declareradialshading\rrd@radial
    \let\pgf@declarefunctionalshading\rrd@functional
    \let\pgfdeclarefading\rrd@fading}%
  \def\pgf@declarehorizontalshading[##1]##2##3##4{\rrd@ifempty{##1}%
    {\rrd@shading{\rrd@length{##3}{##4}}{##2}{\pgfdeclarehorizontalshading{##2}{##3}{##4}}}%
    {\rrd@horizontal[##1]{##2}{##3}{##4}}}%
  \def\pgf@declareverticalshading[##1]##2##3##4{\rrd@ifempty{##1}%
    {\rrd@shading{\rrd@length{##3}{##4}}{##2}{\pgfdeclareverticalshading{##2}{##3}{##4}}}%
    {\rrd@vertical[##1]{##2}{##3}{##4}}}%
  \def\pgf@declareradialshading[##1]##2##3##4{\rrd@ifempty{##1}%
    {\rrd@shading{\rrd@centre{##3}{##4}}{##2}{\pgfdeclareradialshading{##2}{##3}{##4}}}%
    {\rrd@radial[##1]{##2}{##3}{##4}}}%
  \def\pgf@declarefunctionalshading[##1]##2##3##4##5##6{\rrd@ifempty{##1}%
    {\rrd@shading{\rrd@function{##3}{##4}{##5}{##6}}{##2}{\pgfdeclarefunctionalshading{##2}{##3}{##4}{##5}{##6}}}%
    {\rrd@functional[##1]{##2}{##3}{##4}{##5}{##6}}}%
  \long\def\pgfdeclarefading##1##2{\rrd@simplefalse
    \rrd@simple##2\rrd@stop\pgfuseshading{}\rrd@end
    \ifrrd@simple\rrd@hold{\pgfdeclarefading{##1}{##2}}\else\rrd@fading{##1}{##2}\fi}}
\def\rrd@pdfcol{%
  \let\rrd@stack\pdfcolInitStack
  \rrd@hold{\let\pdfcolInitStack\rrd@stack}%
  \def\pdfcolInitStack##1{\rrd@stack{##1}\rrd@hold{\rrd@again{##1}}}}
\def\rrd@again#1{%
  \expandafter\let\expandafter\rrd@number\csname pdfcol@Stack@#1\endcsname
  \global\expandafter\let\csname pdfcol@Stack@#1\endcsname\relax
  \pdfcolInitStack{#1}%
  \ifnum\rrd@number=\csname pdfcol@Stack@#1\endcsname\else\rrd@changed\fi}
\AddToHook{package/pgfcore/after}{\rrd@pgf}
\AddToHook{package/pdfcol/after}{\rrd@pdfcol}
\makeatother
`;
const HOLD_FILE = "hold.tex";

/** Where formats live inside the chroot, and its tmpfs's mountpoint. */
export const FORMAT_ROOT = "run";
const FORMAT_SUBDIR = "rrd-fmt";
export const FORMAT_DIR = `/${FORMAT_ROOT}/${FORMAT_SUBDIR}`;

/** The engines whose formats can carry a preamble, and the base each dumps from. */
export const FORMAT_ENGINES = { pdflatex: "pdflatex", latex: "latex" };

/**
 * The preamble of a document's source: everything before \begin{document},
 * or null when there is none to dump. A \begin{document} inside a comment is
 * not the start of the body.
 */
export function preambleOf(text) {
  if (typeof text !== "string") return null;
  const lines = text.split("\n");
  let offset = 0;
  for (const line of lines) {
    const code = line.replace(/(^|[^\\])%.*$/, "$1");
    const at = code.indexOf("\\begin{document}");
    if (at >= 0) {
      const preamble = text.slice(0, offset + at);
      return /\\documentclass/.test(preamble) ? preamble : null;
    }
    offset += line.length + 1;
  }
  return null;
}

/**
 * Whether a job can be dumped. The dump hands the file name to TeX as text
 * on mylatexformat's command line, where a space ends the name, so names
 * that need quoting are compiled without a format rather than quoted twice.
 */
export function formatEligible({ job, compiler }) {
  return Object.hasOwn(FORMAT_ENGINES, compiler) && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(job);
}

/**
 * The project files a dump read, from its -recorder list: INPUT lines whose
 * path is relative to the project (the dump runs there) or under /project.
 * The distribution's files are not the project's to change, and the format's
 * own output is not an input.
 */
export function localInputs(fls) {
  const paths = new Set();
  for (const line of String(fls || "").split(/\r?\n/)) {
    const match = line.match(/^INPUT (.+)$/);
    if (!match) continue;
    let path = match[1].trim();
    if (path.startsWith("/project/")) path = path.slice("/project/".length);
    else if (path.startsWith("/")) continue;
    path = path.replace(/^(\.\/)+/, "");
    if (path && !path.split("/").includes("..")) paths.add(path);
  }
  return [...paths].sort();
}

/**
 * Every file a dump read, from its -recorder list: the distribution's by
 * their absolute paths inside the chroot, the project's relative to it.
 * What a kept format is checked against when a later session brings it
 * back (filesSignature()), since that session did not watch it being built.
 */
export function dumpInputs(fls) {
  const paths = new Set();
  for (const line of String(fls || "").split(/\r?\n/)) {
    const match = line.match(/^INPUT (.+)$/);
    if (!match) continue;
    let path = match[1].trim();
    if (path.startsWith("/project/")) path = path.slice("/project/".length);
    path = path.replace(/^(\.\/)+/, "");
    if (path && !path.split("/").includes("..")) paths.add(path);
  }
  return [...paths].sort();
}

/**
 * One digest for the size and mtime of any number of files -- absolute
 * paths inside the chroot, or relative to the project -- or null when the
 * guest gives none. The list and the answer travel through the share
 * (scriptOutput()), NUL-separated so any name survives, and one `stat` reads
 * them all: a loop of one `stat` a file cost 8.0 s for a dump's 216 files,
 * ~37 ms a process on the guest. A missing file's complaint is part of what
 * is digested, so it changes the digest.
 */
export async function filesSignature(run, emulator, paths, { mountpoint = MOUNTPOINT } = {}) {
  const full = paths.map((path) => (path.startsWith("/") ? `${mountpoint}${path}` : `${mountpoint}/project/${path}`));
  const output = await scriptOutput(run, emulator, SIGNATURE_SCRIPT, [], {
    input: new TextEncoder().encode(full.map((path) => `${path}\0`).join(""))
  });
  const match = output.match(/^([0-9a-f]{32})/);
  return match ? match[1] : null;
}

const SIGNATURE_SCRIPT = "xargs -0 stat -L -c '%s %y %n' 2>&1 | md5sum | cut -c1-32\n";

/**
 * One digest for the size and mtime of the given project files, or null when
 * it cannot be asked (a list too long for one console line) or answered. The
 * digest is computed in the guest, so a long list still comes back as one
 * short line; a missing file stats to nothing, which changes the digest.
 */
export async function inputSignature(run, paths, { mountpoint = MOUNTPOINT } = {}) {
  const names = paths.map(quote).join(" ");
  const command = `cd ${quote(`${mountpoint}/project`)} && ` +
    `{ stat -c '%s %y %n' ${names || "/dev/null"} 2>&1; } | md5sum | sed 's/^/sig:/'`;
  if (command.length + 16 > MAX_LINE_BYTES) return null;
  const { output } = await rc(run, command);
  const match = String(output).match(/sig:([0-9a-f]{32})/);
  return match ? match[1] : null;
}

/** Mount the format tmpfs over the chroot's /run, once a session. */
export async function ensureFormatDir(run, { mountpoint = MOUNTPOINT } = {}) {
  const target = `${mountpoint}/${FORMAT_ROOT}`;
  const mounted = await rc(run, `mount | grep -q ' ${target} type tmpfs '`);
  if (!mounted.ok) {
    const made = await rc(run, `test -d ${target} && mount -t tmpfs -o size=256m tmpfs ${target} 2>&1`);
    if (!made.ok) return false;
  }
  const dir = await rc(run, `mkdir -p ${target}/${FORMAT_SUBDIR}`);
  return dir.ok;
}

/**
 * Dump a job's preamble into a format. Built under a temporary name and
 * renamed when the dump succeeded, so a stopped or failed dump never leaves a
 * file that looks usable.
 *
 * The format is stored uncompressed (header), and its gzip beside it as
 * `<name>.fmt.gz` for the browser to keep (compressedFormat()); a dump that
 * is somehow not gzip is stored as it is, with no `.gz`. The recorder list
 * gets the engine and the base format as two more inputs, so a kept format
 * is also checked against those. HOLD is read first and is in neither list:
 * it is this file's, not the document's, and gone with the tmpfs.
 *
 * @param {Function} run the runner the dump itself uses (stoppable or not)
 * @param {Object} emulator the 9p side, for reading the recorder list
 * @param {{job: string, compiler: string, name: string, cleanup?: Function, timeoutMs?: number}} options
 * @returns {Promise<{ok: boolean, path?: string, inputs?: string[], files?: string[], ms: number}>}
 *   `inputs`: the project files checked each compile; `files`: everything
 *   the dump read, checked when a later session brings the format back
 */
export async function buildFormat(run, emulator, {
  job, compiler, name, cleanup = run, mountpoint = MOUNTPOINT, timeoutMs = 1800000
}) {
  const started = Date.now();
  if (!formatEligible({ job, compiler }) || !/^[A-Za-z0-9_-]+$/.test(name)) return { ok: false, ms: 0 };
  if (!await ensureFormatDir(cleanup, { mountpoint })) return { ok: false, ms: Date.now() - started };
  const base = FORMAT_ENGINES[compiler];
  const temp = `${name}-partial`;
  await writeDiskFile(cleanup, emulator, {
    path: `${FORMAT_ROOT}/${FORMAT_SUBDIR}/${HOLD_FILE}`, bytes: new TextEncoder().encode(HOLD), mountpoint
  });
  const dumped = await inside(
    run,
    `cd /project && rm -f ${FORMAT_DIR}/${temp}.* && ${compiler} -ini -interaction=nonstopmode -recorder ` +
    `-jobname=${temp} -output-directory=${FORMAT_DIR} '&${base}' '\\input' ${FORMAT_DIR}/${HOLD_FILE} '\\input' mylatexformat.ltx ${job}.tex > /dev/null && ` +
    `cd ${FORMAT_DIR} && test -s ${temp}.fmt && ` +
    `{ gunzip -c ${temp}.fmt > ${name}.fmt 2>/dev/null && mv ${temp}.fmt ${name}.fmt.gz || mv ${temp}.fmt ${name}.fmt; } && ` +
    `{ grep '^INPUT ' ${temp}.fls; echo "INPUT $(kpsewhich -engine=pdftex ${base}.fmt)"; ` +
    `echo "INPUT $(command -v pdftex)"; } > ${name}.inputs`,
    { mountpoint, timeoutMs }
  );
  if (!dumped.ok) {
    await inside(cleanup, `rm -f ${FORMAT_DIR}/${temp}.* ${FORMAT_DIR}/${name}.*`, { mountpoint }).catch(() => {});
    return { ok: false, ms: Date.now() - started };
  }
  let inputs = [];
  let files = [];
  try {
    const fls = new TextDecoder().decode(
      await readDiskFile(cleanup, emulator, { path: `${FORMAT_ROOT}/${FORMAT_SUBDIR}/${name}.inputs` })
    );
    // Not the document itself (header): its preamble is compared as text.
    inputs = localInputs(fls).filter((path) => path !== `${job}.tex`);
    files = dumpInputs(fls).filter((path) => path !== `${job}.tex` && path !== `${FORMAT_DIR}/${HOLD_FILE}`);
  } catch {
    // Without the list the format cannot be checked against its inputs; it is
    // not used.
    return { ok: false, ms: Date.now() - started };
  }
  await inside(cleanup, `rm -f ${FORMAT_DIR}/${temp}.*`, { mountpoint }).catch(() => {});
  return { ok: true, path: `${FORMAT_DIR}/${name}`, inputs, files, ms: Date.now() - started };
}

/**
 * A dump's gzip, taken out of the tmpfs: its bytes for the browser to keep,
 * and the RAM back. Null when there is none (the dump was not gzip).
 */
export async function compressedFormat(run, emulator, name, { mountpoint = MOUNTPOINT } = {}) {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) return null;
  try {
    return await readDiskFile(run, emulator, { path: `${FORMAT_ROOT}/${FORMAT_SUBDIR}/${name}.fmt.gz`, mountpoint });
  } catch {
    return null;
  } finally {
    await rc(run, `rm -f ${mountpoint}${FORMAT_DIR}/${name}.fmt.gz`).catch(() => {});
  }
}

/**
 * Put a format a browser kept back into the tmpfs, as `<name>.fmt`,
 * uncompressed -- only while every file its dump read still has the size and
 * mtime it had then (`record.files`, `record.signature`). `stale` says the
 * check failed, so the caller can forget the record. The gzip is inflated
 * here, in the page, and the format crosses the share whole: the guest's own
 * gunzip runs emulated, and was most of an 8.6 s restore of a 13.5 MB format.
 *
 * @param {{files: string[], signature: string, bytes: Uint8Array}} record
 * @returns {Promise<{ok: boolean, stale?: boolean, path?: string, ms: number}>}
 */
export async function restoreFormat(run, emulator, record, { name, mountpoint = MOUNTPOINT } = {}) {
  const started = Date.now();
  if (!/^[A-Za-z0-9_-]+$/.test(name) || !record || !(record.bytes instanceof Uint8Array)) return { ok: false, ms: 0 };
  if (!await ensureFormatDir(run, { mountpoint })) return { ok: false, ms: Date.now() - started };
  if (await filesSignature(run, emulator, record.files, { mountpoint }) !== record.signature) {
    return { ok: false, stale: true, ms: Date.now() - started };
  }
  let bytes;
  try { bytes = await gunzip(record.bytes); } catch { return { ok: false, ms: Date.now() - started }; }
  await writeDiskFile(run, emulator, { path: `${FORMAT_ROOT}/${FORMAT_SUBDIR}/${name}.partial`, bytes, mountpoint });
  const { ok } = await rc(run, `cd ${mountpoint}${FORMAT_DIR} && mv ${name}.partial ${name}.fmt`);
  return ok ? { ok: true, path: `${FORMAT_DIR}/${name}`, ms: Date.now() - started } : { ok: false, ms: Date.now() - started };
}

/**
 * The stock format of a compiler's base, copied uncompressed into the tmpfs
 * (header: a third of a pass's start-up was inflating it). Once a session,
 * in the background; null where there is nothing to gain or nowhere to put
 * it. `stock` and `signature` are what baseUsable() checks it against.
 *
 * @returns {Promise<{path: string, stock: string, signature: string}|null>}
 */
export async function plainBase(run, { compiler, mountpoint = MOUNTPOINT } = {}) {
  if (!Object.hasOwn(FORMAT_ENGINES, compiler)) return null;
  if (!await ensureFormatDir(run, { mountpoint })) return null;
  const name = `base-${FORMAT_ENGINES[compiler]}`;
  const { ok, output } = await inside(
    run,
    `f=$(kpsewhich -engine=pdftex ${FORMAT_ENGINES[compiler]}.fmt) && cd ${FORMAT_DIR} && ` +
    `gunzip -c "$f" > ${name}.partial && mv ${name}.partial ${name}.fmt && ` +
    `echo "at:$f" && echo "sig:$(stat -c '%s %y' "$f")"`,
    { mountpoint }
  );
  const stock = String(output).match(/at:(\/\S+)/);
  const signature = String(output).match(/sig:(\d+ \S+ \S+ \S+)/);
  if (!ok || !stock || !signature) {
    await inside(run, `rm -f ${FORMAT_DIR}/${name}.partial ${FORMAT_DIR}/${name}.fmt`, { mountpoint }).catch(() => {});
    return null;
  }
  return { path: `${FORMAT_DIR}/${name}`, stock: stock[1], signature: signature[1] };
}

/** Whether an uncompressed base is still the stock format's copy, and still there. */
export async function baseUsable(run, base, { mountpoint = MOUNTPOINT } = {}) {
  const { ok } = await rc(
    run,
    `test "$(stat -c '%s %y' ${quote(`${mountpoint}${base.stock}`)})" = ${quote(base.signature)} && ` +
    `test -s ${quote(`${mountpoint}${base.path}.fmt`)}`
  );
  return ok;
}

/**
 * Formats kept between sessions, one record per document:
 * {key, text, inputs, files, signature, bytes, ms, savedAt}, `bytes` the
 * gzip -- or {key, text, refused: true, savedAt} for a preamble whose format
 * made a pass fail, so later sessions do not dump it again. A hint, like the
 * browser's chunk cache: a failing store, or a browser without IndexedDB, is
 * a session that dumps again, as before. At most `keep` formats, the least
 * recently saved dropped first: a format is megabytes, a refusal a line.
 */
export function memoryFormatStore({ keep = 3 } = {}) {
  const records = new Map();
  return {
    records,
    async get(key) { return records.get(key) || null; },
    async put(record) {
      records.set(record.key, record);
      for (const key of overKeep([...records.values()], keep)) records.delete(key);
    },
    async delete(key) { records.delete(key); }
  };
}

/** The keys of the formats past `keep`, oldest first; refusals are not counted. */
function overKeep(records, keep) {
  const formats = records.filter((record) => record.bytes).sort((a, b) => a.savedAt - b.savedAt);
  return formats.slice(0, Math.max(0, formats.length - keep)).map((record) => record.key);
}

/** formatStore() in IndexedDB; null where the platform has none. */
export function idbFormatStore(name = "rrd-formats", { keep = 3 } = {}) {
  if (typeof indexedDB === "undefined") return null;
  let opened = null;
  const db = () => (opened ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("formats", { keyPath: "key" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { opened = null; reject(request.error); };
  }));
  const done = (tx) => new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
  const result = (request) => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return {
    async get(key) {
      const record = await result((await db()).transaction("formats").objectStore("formats").get(key));
      return record ? { ...record, bytes: new Uint8Array(record.bytes) } : null;
    },
    async put(record) {
      const tx = (await db()).transaction("formats", "readwrite");
      const store = tx.objectStore("formats");
      store.put(record);
      const all = store.getAll();
      all.onsuccess = () => { for (const key of overKeep(all.result, keep)) store.delete(key); };
      await done(tx);
    },
    async delete(key) {
      const tx = (await db()).transaction("formats", "readwrite");
      tx.objectStore("formats").delete(key);
      await done(tx);
    }
  };
}

/** Whether a format the page built is still in its tmpfs (gone after a reboot). */
export async function formatPresent(run, path, { mountpoint = MOUNTPOINT } = {}) {
  const { ok } = await rc(run, `test -s ${quote(`${mountpoint}${path}.fmt`)}`);
  return ok;
}
