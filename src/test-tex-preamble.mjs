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
  HOLD,
  preambleOf, formatEligible, localInputs, inputSignature, buildFormat, formatPresent,
  ensureFormatDir, FORMAT_DIR, dumpInputs, filesSignature, plainBase, baseUsable,
  compressedFormat, restoreFormat, memoryFormatStore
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
  eq("everything it read keeps the distribution's absolute paths",
     dumpInputs(fls), ["/usr/share/texmf-dist/tex/latex/base/article.cls", "fqdoa.tex", "macros.tex", "styles/local.sty"]);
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
    "/disk/run/rrd-fmt/pre-1.inputs": enc("INPUT ./main.tex\nINPUT /usr/share/texmf-dist/x.sty\nINPUT ./macros.tex\n" +
      "INPUT /run/rrd-fmt/hold.tex\n")
  });
  const guest = scriptedGuest([
    [/mount \| grep -q ' \/disk\/run type tmpfs '/, ["", 1]],
    [/^test -d \/disk\/run && mount -t tmpfs/, ["", 0]],
    [/^test -f /, ["", 0]]
  ], emulator);
  const built = await buildFormat(guest, emulator, { job: "main", compiler: "pdflatex", name: "pre-1" });
  check("it succeeds", built.ok, JSON.stringify(built));
  eq("the format's chroot path, without .fmt", built.path, `${FORMAT_DIR}/pre-1`);
  // The document itself is not an input that is checked: a save of its body
  // changed its mtime and refused the format, which was then never dumped
  // again because its preamble had not changed.
  eq("and the project files it read, not the document itself", built.inputs, ["macros.tex"]);
  eq("everything it read, for a later session's check", built.files, ["/usr/share/texmf-dist/x.sty", "macros.tex"]);
  const dump = guest.seen.find((c) => c.includes("mylatexformat.ltx"));
  check("the dump is mylatexformat over pdflatex's own format",
        /pdflatex -ini -interaction=nonstopmode -recorder /.test(dump) && dump.includes("'\\''&pdflatex'\\'' '\\''\\input'\\'' /run/rrd-fmt/hold.tex '\\''\\input'\\'' mylatexformat.ltx main.tex"), dump);
  // What a format loses is held back from the dump: read before the preamble,
  // so in place before it, and in no list a later session checks.
  check("after the file that holds shadings and colour stacks back, on the tmpfs before the dump",
        guest.seen.findIndex((c) => /^mkdir -p .*cp .*'\/disk\/run\/rrd-fmt\/hold\.tex'/.test(c)) >= 0 &&
        guest.seen.findIndex((c) => c.includes("/hold.tex'")) < guest.seen.indexOf(dump), JSON.stringify(guest.seen));
  check("into the tmpfs, under a temporary name, renamed only when it is there",
        dump.includes(`-output-directory=${FORMAT_DIR}`) && dump.includes("-jobname=pre-1-partial") &&
        dump.includes("cd /run/rrd-fmt && test -s pre-1-partial.fmt && "), dump);
  check("kept uncompressed, its gzip beside it -- or as it is, when it is not gzip",
        dump.includes("{ gunzip -c pre-1-partial.fmt > pre-1.fmt 2>/dev/null && mv pre-1-partial.fmt pre-1.fmt.gz || " +
                      "mv pre-1-partial.fmt pre-1.fmt; }"), dump);
  check("the engine and the base format join the files it read",
        dump.includes('echo "INPUT $(kpsewhich -engine=pdftex pdflatex.fmt)"') && dump.includes('echo "INPUT $(command -v pdftex)"'), dump);
  check("the tmpfs is mounted over the chroot's /run, never the disk",
        guest.seen.some((c) => /mount -t tmpfs -o size=\d+m tmpfs \/disk\/run/.test(c)));
  check("and the dump's console line fits", dump.length < 900, String(dump.length));
}
{
  // TeX that every dump reads, so a slip in it costs every document its
  // format: its braces balance, each macro it uses is its own or pgf's by
  // name, and everything it replaces is put back before anything held runs.
  const code = HOLD.replace(/\\[{}]/g, "");
  eq("the held-back list's braces balance", code.split("{").length, code.split("}").length);
  const defined = new Set([...HOLD.matchAll(/\\(?:def|newif\\if|let|edef|xdef)\\?(rrd@\w+)/g)].map((m) => m[1]));
  const used = new Set([...HOLD.matchAll(/\\(?:if)?(rrd@[a-z]+)/g)].map((m) => m[1]));
  eq("it uses no name it does not define", [...used].filter((n) => ![...defined].some((d) => n === d || n === `${d}true` || n === `${d}false`)
     && !["rrd@now", "rrd@from", "rrd@to", "rrd@tail", "rrd@number", "rrd@stop", "rrd@end"].includes(n)), []);
  const replaced = [...HOLD.matchAll(/\n  \\(?:long\\)?def\\(pgf[\w@]+|pdfcol\w+)/g)].map((m) => m[1]);
  eq("the declarations it replaces", replaced, ["pgf@declarehorizontalshading", "pgf@declareverticalshading", "pgf@declareradialshading",
     "pgf@declarefunctionalshading", "pgfdeclarefading", "pdfcolInitStack"]);
  check("each is put back by the run that loads the format", replaced.every((n) => HOLD.includes(`{\\let\\${n}\\rrd@`) || HOLD.includes(`\n    \\let\\${n}\\rrd@`)));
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

// ------------------------------------------------- the stock format, uncompressed

console.log("\nthe stock format, uncompressed in the tmpfs");
{
  const stock = "/usr/share/texmf-dist/web2c/pdftex/pdflatex.fmt";
  const guest = scriptedGuest([
    [/mount \| grep -q/, ["", 0]],
    [/kpsewhich -engine=pdftex pdflatex\.fmt/, [`at:${stock}\nsig:2136340 2026-10-01 10:00:00.0 +0000`, 0]]
  ]);
  const base = await plainBase(guest, { compiler: "pdflatex" });
  eq("its chroot path, its source, and the source's size and mtime", base,
     { path: `${FORMAT_DIR}/base-pdflatex`, stock, signature: "2136340 2026-10-01 10:00:00.0 +0000" });
  const sent = guest.seen.find((c) => c.includes("kpsewhich"));
  check("inflated into the tmpfs under a temporary name, renamed when whole",
        sent.includes("gunzip -c \"$f\" > base-pdflatex.partial && mv base-pdflatex.partial base-pdflatex.fmt"), sent);
  eq("latex has its own", (await plainBase(scriptedGuest([[/mount \| grep -q/, ["", 0]],
    [/latex\.fmt/, ["at:/x/latex.fmt\nsig:1 2026-10-01 10:00:00.0 +0000", 0]]]), { compiler: "latex" })).path,
     `${FORMAT_DIR}/base-latex`);
  eq("an engine whose formats carry no preamble has none", await plainBase(scriptedGuest([]), { compiler: "xelatex" }), null);
  const failing = scriptedGuest([[/mount \| grep -q/, ["", 0]], [/kpsewhich/, ["gunzip: invalid magic", 1]]]);
  eq("a stock format that is not gzip gains nothing, and is not copied", await plainBase(failing, { compiler: "pdflatex" }), null);
  check("and the partial copy is removed", failing.seen.some((c) => c.includes("rm -f /run/rrd-fmt/base-pdflatex.partial")));

  const check1 = scriptedGuest([[/^test "\$\(stat/, ["", 0]]]);
  check("usable while the stock format is the one copied, and the copy is there", await baseUsable(check1, base));
  check("asked in one command, outside the chroot",
        check1.seen.length === 1 && check1.seen[0] ===
        `test "$(stat -c '%s %y' '/disk${stock}')" = '2136340 2026-10-01 10:00:00.0 +0000' && test -s '/disk${FORMAT_DIR}/base-pdflatex.fmt'`,
        check1.seen[0]);
  check("not once either has changed", !await baseUsable(scriptedGuest([[/^test/, ["", 1]]]), base));
}

// ------------------------------------------------- kept between sessions

/**
 * scriptOutput()'s scripts, played: `answer(stdin)` is what the script prints,
 * given the list the share handed it on stdin.
 */
function scriptGuest(emulator, answer, more = []) {
  return scriptedGuest([
    [/^sh '\/mnt\/script-/, (bare) => {
      const input = bare.match(/< '\/mnt\/([^']+)'/);
      const out = bare.match(/> '\/mnt\/([^']+)'/)[1];
      emulator.files.set(out, enc(answer(input ? new TextDecoder().decode(emulator.files.get(input[1])) : "")));
      return ["", 0];
    }],
    ...more
  ], emulator);
}

console.log("\nthe signature of everything a dump read");
{
  const emulator = fakeEmulator();
  let listed = null;
  const guest = scriptGuest(emulator, (stdin) => { listed = stdin; return "0123456789abcdef0123456789abcdef\n"; });
  const paths = ["/usr/share/texmf-dist/tex/latex/tikz.sty", "macros.tex", ...Array.from({ length: 300 }, (_, i) => `/usr/share/x/f${i}.tex`)];
  eq("one digest", await filesSignature(guest, emulator, paths), "0123456789abcdef0123456789abcdef");
  const sent = listed.split("\0");
  eq("the list travels on the script's stdin, whole, NUL-separated", sent.length, paths.length + 1);
  eq("rooted at the disk: the distribution's paths as they are, the project's under it",
     [sent[0], sent[1]], ["/disk/usr/share/texmf-dist/tex/latex/tikz.sty", "/disk/project/macros.tex"]);
  check("so three hundred paths are one short command", guest.seen.filter((c) => c.startsWith("sh ")).length === 1 &&
        guest.seen.every((c) => c.length < 200), guest.seen[0]);
  eq("no answer is no signature", await filesSignature(scriptGuest(fakeEmulator(), () => ""), fakeEmulator(), ["a"]), null);
}

console.log("\na kept format brought back");
{
  const record = { files: ["/usr/x.sty", "macros.tex"], signature: "a".repeat(32),
                   bytes: new Uint8Array((await import("node:zlib")).gzipSync(enc("a format"))) };
  const emulator = fakeEmulator();
  const guest = scriptGuest(emulator, () => "a".repeat(32) + "\n", [[/mount \| grep -q/, ["", 0]]]);
  const restored = await restoreFormat(guest, emulator, record, { name: "pre-9" });
  check("restored when everything it read is as it was", restored.ok, JSON.stringify(restored));
  eq("under the name asked for", restored.path, `${FORMAT_DIR}/pre-9`);
  check("through the share into the tmpfs",
        guest.seen.some((c) => /^mkdir -p '\/disk\/run\/rrd-fmt' && cp '\/mnt\/in-[^']+' '\/disk\/run\/rrd-fmt\/pre-9\.partial'/.test(c)));
  check("the files checked before anything is written",
        guest.seen.findIndex((c) => c.startsWith("sh ")) < guest.seen.findIndex((c) => c.includes("pre-9.partial")));

  const staleEmulator = fakeEmulator();
  const stale = scriptGuest(staleEmulator, () => "b".repeat(32) + "\n", [[/mount \| grep -q/, ["", 0]]]);
  const refused = await restoreFormat(stale, staleEmulator, record, { name: "pre-10" });
  eq("not when a file it read changed since: stale", [refused.ok, refused.stale], [false, true]);
  check("and nothing is written then", !stale.seen.some((c) => c.includes("pre-10")));
}
{
  const emulator = fakeEmulator({ "/disk/run/rrd-fmt/pre-1.fmt.gz": enc("the gzip") });
  const guest = scriptedGuest([[/^test -f /, ["", 0]]], emulator);
  eq("a dump's gzip comes out of the tmpfs", new TextDecoder().decode(await compressedFormat(guest, emulator, "pre-1")), "the gzip");
  check("and leaves it", guest.seen.some((c) => c === "rm -f /disk/run/rrd-fmt/pre-1.fmt.gz"));
  eq("one with no gzip has none to keep",
     await compressedFormat(scriptedGuest([[/^test -f /, ["", 1]]], fakeEmulator()), fakeEmulator(), "pre-2"), null);
}

console.log("\nthe browser's store of them");
{
  const store = memoryFormatStore({ keep: 2 });
  await store.put({ key: "a", bytes: enc("a"), savedAt: 1 });
  await store.put({ key: "b", bytes: enc("b"), savedAt: 2 });
  await store.put({ key: "a", bytes: enc("a"), savedAt: 3 });
  await store.put({ key: "c", bytes: enc("c"), savedAt: 4 });
  eq("at most `keep`, the least recently saved dropped", [...store.records.keys()].sort(), ["a", "c"]);
  eq("a record by its key", (await store.get("c")).savedAt, 4);
  await store.delete("c");
  eq("and gone when deleted", await store.get("c"), null);
}
{
  // A refusal is a line, kept so a later session does not dump, restore and
  // fail the same preamble again; it does not push a format out.
  const store = memoryFormatStore({ keep: 1 });
  await store.put({ key: "f", bytes: enc("a format"), savedAt: 1 });
  await store.put({ key: "r1", text: "\\documentclass{x}", refused: true, savedAt: 2 });
  await store.put({ key: "r2", text: "\\documentclass{y}", refused: true, savedAt: 3 });
  eq("refusals are kept beside the formats, not counted against them", [...store.records.keys()].sort(), ["f", "r1", "r2"]);
  await store.put({ key: "g", bytes: enc("another"), savedAt: 4 });
  eq("formats are", [...store.records.keys()].sort(), ["g", "r1", "r2"]);
}
{
  // The restore inflates in the page and sends the format across whole.
  const { gzipSync } = await import("node:zlib");
  const raw = enc("an uncompressed format, ".repeat(100));
  const record = { files: ["a.sty"], signature: "c".repeat(32), bytes: new Uint8Array(gzipSync(raw)) };
  const emulator = fakeEmulator();
  const guest = scriptGuest(emulator, () => "c".repeat(32) + "\n", [[/mount \| grep -q/, ["", 0]]]);
  const created = new Map();
  const create = emulator.create_file;
  emulator.create_file = async (name, bytes) => { created.set(name, bytes); return create(name, bytes); };
  const restored = await restoreFormat(guest, emulator, record, { name: "pre-11" });
  const sent = [...created.values()].find((b) => b.length === raw.length);
  check("the format reaches the share inflated", restored.ok && sent && sent.every((b, i) => b === raw[i]));
  check("written under a temporary name, renamed when whole",
        guest.seen.some((c) => c.includes("'/disk/run/rrd-fmt/pre-11.partial'")) &&
        guest.seen.some((c) => c === "cd /disk/run/rrd-fmt && mv pre-11.partial pre-11.fmt"));
  check("and the guest inflates nothing", !guest.seen.some((c) => c.includes("gunzip")));
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
