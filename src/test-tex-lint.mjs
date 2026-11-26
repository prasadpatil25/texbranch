// Tests for reading ChkTeX's report (src/tex/lint.js).
//
// The fixture is real: the TeX image's own chktex 1.7.8, run in a chroot of
// the image over testdata/tex/chktex-source.tex with the exact command
// chktexCommand builds, wrote testdata/tex/chktex.out. So the parser is
// checked against what the guest prints -- including the two surprises it
// was built around: the format's !n newline came out literally (hence the @@
// separator), and with no chktexrc in the image `\item one` was flagged
// "Command terminated with space" until warning 1 was switched off.
//
// Run with: node src/test-tex-lint.mjs

import { readFileSync } from "node:fs";
import { chktexCommand, parseChktex, REPORT_IN_CHROOT } from "./tex/lint.js";

let passed = 0, failed = 0;
const failures = [];
function check(name, ok, detail = "") {
  if (ok) { passed++; console.log("  PASS  " + name); }
  else { failed++; failures.push(name); console.log("  FAIL  " + name + (detail ? "   [" + detail + "]" : "")); }
}
function eq(name, actual, expected) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected),
        `got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
}

const report = readFileSync(new URL("./testdata/tex/chktex.out", import.meta.url), "utf8");
const source = readFileSync(new URL("./testdata/tex/chktex-source.tex", import.meta.url), "utf8").split(/\r?\n/);

console.log("\nthe command");
{
  const command = chktexCommand("main file.tex");
  check("checks only the named file", command.includes(" -I0 "));
  check("with the three noisy checks off", /-n1 -n3 -n24/.test(command));
  check("the path is quoted", command.includes("'main file.tex'"));
  check("and the report goes to the chroot's /tmp, not the project", command.includes(`> ${REPORT_IN_CHROOT}`));
  check("short enough for the console with room for the chroot wrapper", command.length < 300, String(command.length));
}

console.log("\nreading the image's real report");
{
  const items = parseChktex(report);
  eq("every record, none lost to the missing newlines", items.length, 8);
  const mismatch = items.find((i) => i.number === 9);
  eq("the environment mismatch is found, at its line and column",
     mismatch && [mismatch.line, mismatch.column, mismatch.length], [8, 1, 4]);
  check("its message names both environments", mismatch && /itemize.*enumerate/.test(mismatch.message));
  check("and says which check it was", mismatch && mismatch.message.endsWith("(chktex 9)"));
  eq("Warnings are information in the gutter, not errors",
     [...new Set(items.map((i) => i.severity))], ["info"]);
  const dots = items.find((i) => i.number === 11);
  eq("columns are 1-based and point at the text", dots &&
     source[dots.line - 1].slice(dots.column - 1, dots.column - 1 + dots.length), "...");
  check("\\item is not flagged (warning 1 is off)", !items.some((i) => i.number === 1));
  check("a message with a pipe in it would survive",
        parseChktex("Warning|99|1|1|1|a | b@@")[0].message === "a | b (chktex 99)");
  eq("an Error kind is a warning", parseChktex("Error|5|2|3|1|bad@@")[0].severity, "warning");
  eq("an empty report is no diagnostics", parseChktex(""), []);
  eq("noise (the resource-file complaint) is not a diagnostic",
     parseChktex("chktex: WARNING -- Could not find global resource file.\n"), []);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
