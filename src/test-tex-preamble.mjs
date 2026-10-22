// Tests for dumping a document's preamble as a format.
//
// A format the chain loads stands in for the preamble it was built from, so
// the one failure that matters is loading it when that is no longer true: a
// preamble edited since, a project file the dump read since changed, a
// compiler switched. Those are what these check, along with the dump's own
// shape (built under a temporary name, renamed only on success, never on the
// disk) and the refusals (engines that cannot dump, names TeX would split).
//
// Run with: node src/test-tex-preamble.mjs

import {
  preambleOf, formatEligible, localInputs, inputSignature, buildFormat, formatPresent,
  ensureFormatDir, FORMAT_DIR
} from "./tex/preamble.js";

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

/** A guest answering from patterns; a reply may put bytes into the share. */
function scriptedGuest(replies, emulator = null) {
  const seen = [];
  const run = async (command) => {
    const bare = command.replace(/; echo rc=\$\?$/, "");
    seen.push(bare);
    let reply = "", code = 0;
    for (const [pattern, value] of replies) {
      if (!pattern.test(bare)) continue;
      const resolved = typeof value === "function" ? value(bare, seen) : value;
      if (Array.isArray(resolved)) [reply, code] = resolved;
      else reply = resolved;
      break;
    }
    const share = bare.match(/^cp '([^']+)' '\/mnt\/([^']+)'/);
    if (share && emulator && emulator.disk[share[1]]) emulator.files.set(share[2], emulator.disk[share[1]]);
    return `${bare}\n${reply}\nrc=${code}`;
  };
  run.seen = seen;
  return run;
}
function fakeEmulator(disk = {}) {
  const files = new Map();
  return {
    files, disk,
    create_file: async (name, bytes) => { files.set(name, bytes); },
    read_file: async (name) => {
      if (!files.has(name)) throw new Error(`not in the share: ${name}`);
      return files.get(name);
    }
  };
}
const enc = (text) => new TextEncoder().encode(text);

// ------------------------------------------------------------------ preamble

console.log("\nthe preamble of a source");
{
  const doc = "\\documentclass{article}\n\\usepackage{x}\n\\begin{document}\nbody\n\\end{document}\n";
  eq("everything before \\begin{document}", preambleOf(doc), "\\documentclass{article}\n\\usepackage{x}\n");
  eq("a commented \\begin{document} is not the body",
     preambleOf("\\documentclass{article}\n% \\begin{document}\n\\begin{document}x"),
     "\\documentclass{article}\n% \\begin{document}\n");
  eq("an escaped percent is not a comment",
     preambleOf("\\documentclass{article}\\def\\p{100\\%}\\begin{document}"),
     "\\documentclass{article}\\def\\p{100\\%}");
  eq("a fragment with no \\documentclass has none", preambleOf("\\section{A}\\begin{document}"), null);
  eq("nor does a source with no body", preambleOf("\\documentclass{article}\n"), null);
  eq("nor something that is not text", preambleOf(null), null);
}

console.log("\nwhich jobs can be dumped");
{
  check("pdflatex", formatEligible({ job: "main", compiler: "pdflatex" }));
  check("latex", formatEligible({ job: "paper_v2", compiler: "latex" }));
  // XeTeX cannot put fontspec's native fonts into a format.
  check("not xelatex", !formatEligible({ job: "main", compiler: "xelatex" }));
  check("not lualatex", !formatEligible({ job: "main", compiler: "lualatex" }));
  // The dump hands the name to TeX as text, where a space ends it.
  check("not a name with a space", !formatEligible({ job: "Resume v0.2", compiler: "pdflatex" }));
  check("not a name with a quote", !formatEligible({ job: "it's", compiler: "pdflatex" }));
}

console.log("\nthe project files a dump read");
{
  const fls = [
    "PWD /project",
    "INPUT /usr/share/texmf-dist/tex/latex/base/article.cls",
    "INPUT ./macros.tex",
    "INPUT ./macros.tex",
    "INPUT styles/local.sty",
    "INPUT /project/fqdoa.tex",
    "INPUT ../outside.tex",
    "OUTPUT /run/rrd-fmt/pre-partial.fmt"
  ].join("\n");
  eq("relative and /project paths, deduplicated and sorted; the distribution, outputs and escapes left out",
     localInputs(fls), ["fqdoa.tex", "macros.tex", "styles/local.sty"]);
  eq("an empty list is empty", localInputs(""), []);
}

// ---------------------------------------------------------------- signature

console.log("\nthe signature of those files");
{
  const guest = scriptedGuest([[/md5sum/, ["sig:0123456789abcdef0123456789abcdef", 0]]]);
  const sig = await inputSignature(guest, ["main.tex", "my style.sty"]);
  eq("one digest for all of them", sig, "0123456789abcdef0123456789abcdef");
  const sent = guest.seen[0];
  check("size and nanosecond mtime, read in the project", /cd '\/disk\/project' && \{ stat -c '%s %y %n'/.test(sent), sent);
  check("every path quoted", sent.includes("'my style.sty'"), sent);
  check("and the digest made in the guest", /\| md5sum/.test(sent), sent);
}
{
  const guest = scriptedGuest([]);
  const many = Array.from({ length: 80 }, (_, i) => `chapters/chapter-${i}.tex`);
  eq("a list too long for one console line cannot be signed", await inputSignature(guest, many), null);
  eq("and nothing is sent for it", guest.seen.length, 0);
  eq("an unreadable answer is no signature",
     await inputSignature(scriptedGuest([[/md5sum/, ["", 1]]]), ["a.tex"]), null);
}

// --------------------------------------------------------------------- dump

console.log("\ndumping the preamble");
{
  const emulator = fakeEmulator({
    "/disk/run/rrd-fmt/pre-1.inputs": enc("INPUT ./main.tex\nINPUT /usr/share/texmf-dist/x.sty\nINPUT ./macros.tex\n")
  });
  const guest = scriptedGuest([
    [/mount \| grep -q ' \/disk\/run type tmpfs '/, ["", 1]],
    [/^test -d \/disk\/run && mount -t tmpfs/, ["", 0]],
    [/^test -f /, ["", 0]]
  ], emulator);
  const built = await buildFormat(guest, emulator, { job: "main", compiler: "pdflatex", name: "pre-1" });
  check("it succeeds", built.ok, JSON.stringify(built));
  eq("the format's chroot path, without .fmt", built.path, `${FORMAT_DIR}/pre-1`);
  eq("and the project files it read", built.inputs, ["macros.tex", "main.tex"]);
  const dump = guest.seen.find((c) => c.includes("mylatexformat.ltx"));
  check("the dump is mylatexformat over pdflatex's own format",
        /pdflatex -ini -interaction=nonstopmode -recorder /.test(dump) && dump.includes("'\\''&pdflatex'\\'' mylatexformat.ltx main.tex"), dump);
  check("into the tmpfs, under a temporary name, renamed only when it is there",
        dump.includes(`-output-directory=${FORMAT_DIR}`) && dump.includes("-jobname=pre-1-partial") &&
        /test -s \/run\/rrd-fmt\/pre-1-partial\.fmt && mv \/run\/rrd-fmt\/pre-1-partial\.fmt \/run\/rrd-fmt\/pre-1\.fmt/.test(dump), dump);
  check("the tmpfs is mounted over the chroot's /run, never the disk",
        guest.seen.some((c) => /mount -t tmpfs -o size=\d+m tmpfs \/disk\/run/.test(c)));
}
{
  const emulator = fakeEmulator();
  const guest = scriptedGuest([
    [/mount \| grep -q/, ["", 0]],
    [/mylatexformat/, ["! Undefined control sequence.", 1]]
  ], emulator);
  const built = await buildFormat(guest, emulator, { job: "main", compiler: "pdflatex", name: "pre-2" });
  check("a dump that fails is not ok", !built.ok);
  check("and leaves nothing that looks usable",
        guest.seen.some((c) => c.includes("rm -f /run/rrd-fmt/pre-2-partial.* /run/rrd-fmt/pre-2.*")),
        JSON.stringify(guest.seen));
  check("an existing tmpfs is not mounted again", !guest.seen.some((c) => c.includes("mount -t tmpfs")));
}
{
  const guest = scriptedGuest([]);
  const built = await buildFormat(guest, fakeEmulator(), { job: "main", compiler: "xelatex", name: "pre-3" });
  check("an engine that cannot dump is refused before any command", !built.ok && guest.seen.length === 0);
}
{
  // Stopped part way: the dump's runner refuses, the cleanup runner removes
  // the partial file.
  const guest = scriptedGuest([[/mount \| grep -q/, ["", 0]]]);
  const stopped = async (command, options) => {
    if (command.includes("mylatexformat")) { const e = new Error("stopped"); e.cancelled = true; throw e; }
    return guest(command, options);
  };
  let error = null;
  try { await buildFormat(stopped, fakeEmulator(), { job: "main", compiler: "pdflatex", name: "pre-4", cleanup: guest }); }
  catch (err) { error = err; }
  check("a stopped dump reports the stop", error && error.cancelled);
}
{
  const guest = scriptedGuest([[/^test -s /, ["", 0]]]);
  check("a format still in its tmpfs is present", await formatPresent(guest, `${FORMAT_DIR}/pre-1`));
  check("and asked by its file", guest.seen[0] === `test -s '/disk${FORMAT_DIR}/pre-1.fmt'`, guest.seen[0]);
  check("one gone after a reboot is not", !await formatPresent(scriptedGuest([[/^test -s /, ["", 1]]]), `${FORMAT_DIR}/pre-1`));
  check("a machine without /run has no format dir",
        !await ensureFormatDir(scriptedGuest([[/mount \| grep/, ["", 1]], [/mount -t tmpfs/, ["", 1]]])));
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
