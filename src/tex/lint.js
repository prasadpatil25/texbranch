// Checking a source before it is compiled, with the image's chktex.
//
// Overleaf marks problems as you type; a compile here costs tens of seconds,
// so the cheapest way to catch \begin{itemize} closed by \end{enumerate} is
// a checker that runs in a fraction of that on save. The TeX image carries
// ChkTeX 1.7.8 (/usr/bin/chktex) but no chktexrc -- it warns "Could not find
// global resource file" and runs on its built-in defaults -- so the choices
// below were made against its real output, captured in a chroot of the image
// (testdata/tex/chktex.out, from chktex-source.tex):
//
// - The record format is ours: `-f '%k|%n|%l|%c|%d|%m@@'`. ChkTeX's own
//   newline escape (!n) came out literally in this build, so records end in
//   a separator the parser splits on instead of a line break.
// - -I0: only the file asked about. The page lints the open file on save;
//   following \input would report other files' lines against this one.
// - Three checks off, because without a chktexrc they fire on correct LaTeX:
//   1 ("Command terminated with space", on every `\item text`), 3 ("enclose
//   the previous parenthesis with {}") and 24 ("Delete this space to
//   maintain correct pagereferences", on every `see \ref`).
// - Exit status 2 means "found warnings", not failure; the output decides.

import { quote } from "./files.js";

/** Where the guest writes the report, inside the chroot (the disk's /tmp). */
export const REPORT_IN_CHROOT = "/tmp/rrd-chktex.out";
/** The same file as the disk sees it, for readDiskFile. */
export const REPORT_ON_DISK = "tmp/rrd-chktex.out";

const SEPARATOR = "@@";
const DISABLED = [1, 3, 24];

/** The command that checks one project file (run inside the chroot, cwd /project). */
export function chktexCommand(path) {
  const off = DISABLED.map((n) => `-n${n}`).join(" ");
  return `chktex -q -I0 ${off} -f '%k|%n|%l|%c|%d|%m${SEPARATOR}' ${quote(path)} > ${REPORT_IN_CHROOT} 2>/dev/null`;
}

/**
 * ChkTeX's report as diagnostics: severity (its Error kind is a warning in
 * the gutter, everything else information -- these are suggestions, not
 * failures), the warning number, the 1-based line and column, the length of
 * the marked text, and the message.
 *
 * @returns {Array<{severity: "warning"|"info", number: number, line: number, column: number, length: number, message: string}>}
 */
export function parseChktex(text) {
  const out = [];
  for (const record of String(text || "").split(SEPARATOR)) {
    const fields = record.replace(/^\s+/, "").split("|");
    if (fields.length < 6) continue;
    const [kind, number, line, column, length, ...message] = fields;
    const n = Number(line);
    if (!Number.isInteger(n) || n < 1) continue;
    out.push({
      severity: /^error$/i.test(kind) ? "warning" : "info",
      number: Number(number),
      line: n,
      column: Math.max(1, Number(column) || 1),
      length: Math.max(1, Number(length) || 1),
      message: `${message.join("|").trim()} (chktex ${number})`
    });
  }
  return out;
}
