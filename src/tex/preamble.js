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
//   every time a preamble changes. A new session builds it again, once.
//
// The page builds it in the background after a compile, the way it warms the
// engine after boot, so no compile waits for a dump; a compile that finds a
// usable one passes it as `format`, and compile.js reruns a pass without it if
// the format is what made the pass fail.

import { MOUNTPOINT, rc } from "../guest/fs.js";
import { inside } from "../guest/alpine.js";
import { readDiskFile, quote } from "./files.js";
import { MAX_LINE_BYTES } from "../guest/runner.js";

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
 * @param {Function} run the runner the dump itself uses (stoppable or not)
 * @param {Object} emulator the 9p side, for reading the recorder list
 * @param {{job: string, compiler: string, name: string, cleanup?: Function, timeoutMs?: number}} options
 * @returns {Promise<{ok: boolean, path?: string, inputs?: string[], ms: number}>}
 */
export async function buildFormat(run, emulator, {
  job, compiler, name, cleanup = run, mountpoint = MOUNTPOINT, timeoutMs = 1800000
}) {
  const started = Date.now();
  if (!formatEligible({ job, compiler }) || !/^[A-Za-z0-9_-]+$/.test(name)) return { ok: false, ms: 0 };
  if (!await ensureFormatDir(cleanup, { mountpoint })) return { ok: false, ms: Date.now() - started };
  const base = FORMAT_ENGINES[compiler];
  const temp = `${name}-partial`;
  const dumped = await inside(
    run,
    `cd /project && rm -f ${FORMAT_DIR}/${temp}.* && ${compiler} -ini -interaction=nonstopmode -recorder ` +
    `-jobname=${temp} -output-directory=${FORMAT_DIR} '&${base}' mylatexformat.ltx ${job}.tex > /dev/null && ` +
    `test -s ${FORMAT_DIR}/${temp}.fmt && mv ${FORMAT_DIR}/${temp}.fmt ${FORMAT_DIR}/${name}.fmt && ` +
    `grep '^INPUT ' ${FORMAT_DIR}/${temp}.fls > ${FORMAT_DIR}/${name}.inputs`,
    { mountpoint, timeoutMs }
  );
  if (!dumped.ok) {
    await inside(cleanup, `rm -f ${FORMAT_DIR}/${temp}.* ${FORMAT_DIR}/${name}.*`, { mountpoint }).catch(() => {});
    return { ok: false, ms: Date.now() - started };
  }
  let inputs = [];
  try {
    const fls = await readDiskFile(cleanup, emulator, { path: `${FORMAT_ROOT}/${FORMAT_SUBDIR}/${name}.inputs` });
    inputs = localInputs(new TextDecoder().decode(fls));
  } catch {
    // Without the list the format cannot be checked against its inputs; it is
    // not used.
    return { ok: false, ms: Date.now() - started };
  }
  await inside(cleanup, `rm -f ${FORMAT_DIR}/${temp}.*`, { mountpoint }).catch(() => {});
  return { ok: true, path: `${FORMAT_DIR}/${name}`, inputs, ms: Date.now() - started };
}

/** Whether a format the page built is still in its tmpfs (gone after a reboot). */
export async function formatPresent(run, path, { mountpoint = MOUNTPOINT } = {}) {
  const { ok } = await rc(run, `test -s ${quote(`${mountpoint}${path}.fmt`)}`);
  return ok;
}
