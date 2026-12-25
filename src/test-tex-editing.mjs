// Tests for the editor's bookkeeping (src/tex/editing.js).
//
// Each block replays one way the TeX page lost or misplaced work: keystrokes
// typed during a save marked as saved, a path saved during a project push
// forgotten when the push cleared the set, undo carried from one file into
// the next, an image opened as text and saved back as replacement
// characters, a chapter's error drawn on the main file's gutter, and a
// file clicked during a compile that did not open until the pass ended. The
// page's own wiring is a browser; the decisions it now delegates are here.
//
// Run with: node src/test-tex-editing.mjs

import {
  SaveGate, DirtyPaths, Buffers, FileCopies, PendingSaves, isBinary, projectFile, placeDiagnostics,
  listDiagnostics, diagnosticSources, diagnosticCounts, previewKind, guestChanges, renames, filesUnder, editableText, checkNewPath, isCompiledPdf,
  stopProblem, rememberKey, rememberedKey, forgetKey, applyEdit } from "./tex/editing.js";
import { parse as parseLog } from "./tex/log.js";
import { candidates as mainCandidates, chooseMain, needsSources, isDocument, jobOf, chapterName, onlyChapter } from "./tex/maindoc.js";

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

const bytes = (text) => new TextEncoder().encode(text);
const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

// --------------------------------------------------------------- SaveGate

console.log("\nsaving while the user keeps typing");
{
  // The page's save, in miniature: read the buffer, write it (slowly), then
  // decide whether the buffer is clean. The old rule was "always clean".
  const disk = { text: "" };
  const editor = { text: "", dirty: false };
  const gate = new SaveGate();
  const type = (s) => { editor.text += s; editor.dirty = true; gate.edit(); };
  const save = async () => {
    const token = gate.begin();
    const text = editor.text;
    await tick();
    disk.text = text;
    if (gate.clean(token)) editor.dirty = false;
  };

  type("Hello");
  const saving = save();
  type(", world"); // arrives while the write is in flight
  await saving;
  eq("what was typed during the write is not on the disk yet", disk.text, "Hello");
  check("so the buffer is still dirty", editor.dirty);
  await save();
  eq("and the next save writes it", disk.text, "Hello, world");
  check("after which the buffer is clean", !editor.dirty);
}
{
  const gate = new SaveGate();
  const token = gate.begin();
  check("a save with no edit since is clean", gate.clean(token));
  gate.edit();
  check("one edit since makes it not clean", !gate.clean(token));
}

// --------------------------------------------------------------- DirtyPaths

console.log("\npaths owed to the branch across a push");
{
  const dirty = new DirtyPaths();
  dirty.mark("main.tex");
  dirty.mark("refs.bib");
  const carried = dirty.snapshot();
  // The push is out; the user saves main.tex again and adds a chapter.
  dirty.mark("main.tex");
  dirty.mark("chapters/intro.tex");
  dirty.settle(carried);
  eq("a path saved again during the push is still owed, and so is a new one",
     [...dirty].sort(), ["chapters/intro.tex", "main.tex"]);
  check("a path the push carried and nobody touched is settled", !dirty.has("refs.bib"));
  eq("size counts what is owed", dirty.size, 2);
  dirty.settle(dirty.snapshot());
  eq("settling everything leaves nothing", dirty.size, 0);
}
{
  const dirty = new DirtyPaths();
  dirty.mark("a.tex");
  const carried = dirty.snapshot();
  // A failed push never settles; the snapshot is simply dropped.
  check("an unsettled snapshot leaves the path owed", dirty.has("a.tex") && carried.size === 1);
  eq("iteration yields paths, as a Set did", [...new Set(dirty)], ["a.tex"]);
}

// ------------------------------------------------------------ PendingSaves

console.log("\nbytes a queued save could not put on the disk");
{
  const pending = new PendingSaves();
  const a = bytes("an edit that never landed");
  pending.put("main.tex", a);
  eq("the bytes are kept",
     new TextDecoder().decode(pending.get("main.tex")), "an edit that never landed");
  check("and the file is known to owe them", pending.has("main.tex"));
  eq("size counts the files", pending.size, 1);

  const frozen = pending.snapshot();
  pending.put("intro.tex", bytes("saved again while the push was out"));
  eq("a push's snapshot does not see a later save", [...frozen.keys()], ["main.tex"]);
  eq("while the live set does", pending.size, 2);

  pending.move("main.tex", "chapter.tex");
  check("a rename carries the unsaved bytes", pending.has("chapter.tex") && !pending.has("main.tex"));
  pending.drop("chapter.tex");
  check("a landed write drops them", !pending.has("chapter.tex"));
  pending.clear();
  eq("clear forgets everything", pending.size, 0);
  let refused = null;
  try { pending.put("x.tex", "text"); } catch (err) { refused = err; }
  check("only bytes can be pending", !!refused);
}

// --------------------------------------------------------------- Buffers

console.log("\none editor state per file");
{
  // A state stands in for CodeMirror's: its text and its undo stack.
  const make = (text) => ({ text, undo: [] });
  const buffers = new Buffers({ textOf: (s) => s.text });

  const main = make("\\documentclass{article}");
  main.undo.push("typed in main");
  buffers.put("main.tex", main);

  check("a file never opened has no kept state", buffers.take("intro.tex", "Intro") === null);
  const back = buffers.take("main.tex", "\\documentclass{article}");
  check("returning to a file gets its own state back", back === main);
  eq("with its own history, not another file's", back.undo, ["typed in main"]);

  buffers.put("main.tex", main);
  check("a file changed behind the editor gets no kept state",
        buffers.take("main.tex", "\\documentclass{report}") === null);
  check("and the stale state is gone for good",
        buffers.take("main.tex", "\\documentclass{article}") === null);

  buffers.put("a.tex", make("a"));
  buffers.drop("a.tex");
  check("drop forgets a file", buffers.take("a.tex", "a") === null);
  buffers.put("b.tex", make("b"));
  buffers.clear();
  check("clear forgets every file", buffers.take("b.tex", "b") === null);
}

// ------------------------------------------------------------ FileCopies

console.log("\na file opens from the page's copy while the guest is busy");
{
  // A compile's pass is one console command, and every read waits for the
  // command before it: a file clicked mid-compile opened when the pass ended.
  // The copy is what opens instead; these are the rules that keep it honest.
  const copies = new FileCopies();
  copies.put("main.tex", bytes("read at boot"));
  copies.put("refs.bib", bytes("@book{x}"), "10 t1");
  eq("a copy is what was read", new TextDecoder().decode(copies.get("main.tex")), "read at boot");
  check("a file never read has none", copies.get("intro.tex") === undefined);

  // The scan after: the boot's copy takes its signature, refs.bib's matches.
  copies.scanned(new Map([["main.tex", "12 t1"], ["refs.bib", "10 t1"]]));
  check("a copy read before the scan takes the scan's signature", !!copies.get("main.tex"));
  check("one the scan vouches for is kept", !!copies.get("refs.bib"));

  // A compile or the terminal rewrites refs.bib; the next scan says so.
  copies.scanned(new Map([["main.tex", "12 t1"], ["refs.bib", "11 t2"]]));
  check("a copy whose file the scan shows changed is dropped", copies.get("refs.bib") === undefined);
  check("and the unchanged one stays", !!copies.get("main.tex"));

  // The page's own save between two scans: the copy is the saved text, and
  // the scan that shows the save adopts it rather than dropping it.
  copies.put("main.tex", bytes("saved text"));
  copies.scanned(new Map([["main.tex", "10 t3"]]));
  eq("a save's copy survives the scan that sees the save",
     new TextDecoder().decode(copies.get("main.tex") || new Uint8Array()), "saved text");

  copies.put("ch1.tex", bytes("chapter"), "7 t1");
  copies.scanned(new Map([["main.tex", "10 t3"]]));
  check("a copy of a file the scan no longer lists is dropped", copies.get("ch1.tex") === undefined);

  copies.put("old.tex", bytes("moved"), "5 t1");
  copies.move("old.tex", "new.tex");
  check("a rename moves the copy", copies.get("old.tex") === undefined && !!copies.get("new.tex"));
  copies.drop("new.tex");
  check("a delete drops it", copies.get("new.tex") === undefined);

  // Bounded: the least recently used goes first.
  const small = new FileCopies({ limit: 10 });
  small.put("a", bytes("aaaa"));
  small.put("b", bytes("bbbb"));
  small.get("a");
  small.put("c", bytes("cccc"));
  check("over the limit, the least recently used copy goes", small.get("b") === undefined);
  check("and the recently used ones stay", !!small.get("a") && !!small.get("c"));
  small.put("huge", bytes("x".repeat(11)));
  check("a file larger than the whole limit is not kept", small.get("huge") === undefined && small.size === 2);
}

// --------------------------------------------------------------- isBinary

console.log("\nwhich files the editor must not open");
{
  check("a .tex file is text", !isBinary("main.tex", bytes("\\section{Intro}\n")));
  check("UTF-8 prose is text", !isBinary("notes.txt", bytes("naïve café — ü\n")));
  check("a .png is binary by name", isBinary("figures/plot.png", bytes("anything")));
  check("the extension is case-blind", isBinary("Figure.JPG", bytes("x")));
  check("a .pdf is binary even though its header is ASCII", isBinary("paper.pdf", bytes("%PDF-1.5\n")));
  check("a NUL byte makes an unnamed file binary", isBinary("blob", new Uint8Array([65, 0, 66])));
  check("invalid UTF-8 is binary", isBinary("data.dat", new Uint8Array([0xff, 0xfe, 0x41])));
  check("a dot in a directory is not an extension", !isBinary("v1.png/readme", bytes("hello")));
  // A multi-byte character cut by the 8 KB sniff window is not corruption.
  const long = new Uint8Array(9000).fill(0x61);
  long.set(bytes("é"), 8191);
  check("a character split by the sniff window is still text", !isBinary("long.tex", long));
  check("an empty file is text", !isBinary("empty.tex", new Uint8Array(0)));
}

// --------------------------------------------------------------- diagnostics

console.log("\nwhich gutter a compile message belongs in");
{
  const files = ["main.tex", "chapters/intro.tex", "refs.bib"];
  eq("the log's ./ is not part of the project path", projectFile("./chapters/intro.tex", files), "chapters/intro.tex");
  eq("the chroot's absolute /project path is a project path", projectFile("/project/main.tex", files), "main.tex");
  eq("a package is not a project file", projectFile("/usr/share/texmf-dist/tex/latex/base/article.cls", files), null);
  eq("no name is no file", projectFile(null, files), null);

  const items = [
    { severity: "error", message: "Undefined control sequence", file: "chapters/intro.tex", line: 40 },
    { severity: "error", message: "Missing $ inserted", file: "main.tex", line: 12 },
    { severity: "warning", message: "Option clash", file: "/usr/share/texmf-dist/tex/latex/geometry/geometry.sty", line: 310 },
    { severity: "warning", message: "There were undefined references", file: null, line: null },
    { severity: "error", message: "Runaway argument", file: null, line: 7 }
  ];

  const inMain = placeDiagnostics(items, { open: "main.tex", main: "main.tex", files });
  eq("the main file shows its own error, the package's without a line, and the unfiled ones", inMain, [
    { severity: "error", message: "Missing $ inserted", line: 12 },
    { severity: "warning", message: "Option clash", line: null },
    { severity: "warning", message: "There were undefined references", line: null },
    { severity: "error", message: "Runaway argument", line: 7 }
  ]);
  check("the chapter's line 40 is not drawn on main.tex",
        !inMain.some((d) => d.message === "Undefined control sequence"));

  const inChapter = placeDiagnostics(items, { open: "chapters/intro.tex", main: "main.tex", files });
  eq("the chapter shows exactly its own error", inChapter, [
    { severity: "error", message: "Undefined control sequence", line: 40 }
  ]);

  eq("a file with no messages shows none", placeDiagnostics(items, { open: "refs.bib", main: "main.tex", files }), []);
  eq("no open file, no gutter", placeDiagnostics(items, { open: null, main: "main.tex", files }), []);
  eq("a hint rides along to the gutter, on the file the error is placed in",
     placeDiagnostics([{ ...items[1], hint: "A math-only symbol is outside math mode." }], { open: "main.tex", main: "main.tex", files }),
     [{ severity: "error", message: "Missing $ inserted", line: 12, hint: "A math-only symbol is outside math mode." }]);
}

// --------------------------------------------------------------- the log view's list

console.log("\nwhat a compile reported, as the panel and the log view list it");
{
  // A log in GitHub's file:line form: an undefined command, a fontspec miss
  // whose message is in its (fontspec) lines, a warning, boxes, a rerun
  // request and the undefined-references summary.
  const log = parseLog([
    "This is XeTeX, Version 3.141592653-2.6-0.999998 (TeX Live 2026) (preloaded format=xelatex)",
    "(./main.tex",
    "./main.tex:9: Undefined control sequence.",
    "l.9 \\toprule",
    "",
    "./main.tex:12: Package fontspec Error: ",
    "(fontspec)                The font \"Georgia\" cannot be found; this may be but",
    "(fontspec)                usually is not a fontspec bug.",
    "",
    "l.12 \\setmainfont{Georgia}",
    "",
    "LaTeX Font Warning: Font shape `TU/ptm/m/n' undefined",
    "(Font)              using `TU/lmr/m/n' instead on input line 14.",
    "",
    "Overfull \\hbox (1.98949pt too wide) in paragraph at lines 87--87",
    "[]\\TU/lmr/m/n/10 x",
    "",
    "Underfull \\hbox (badness 10000) in paragraph at lines 90--91",
    "",
    "Underfull \\hbox (badness 10000) in paragraph at lines 90--91",
    "",
    "LaTeX Warning: Label(s) may have changed. Rerun to get cross-references right.",
    "",
    "LaTeX Warning: There were undefined references.",
    ")"
  ].join("\n"));
  const items = listDiagnostics(log);
  eq("errors, warnings and info, in the log's order, rerun requests and the summary left out",
     items.map((i) => i.severity), ["error", "error", "warning", "info", "info"]);
  eq("an undefined command carries its package hint and the line to add",
     [items[0].message, items[0].line, items[0].add], ["Undefined control sequence.", 9, "\\usepackage{booktabs}"]);
  check("a package error that ends at its colon reads its first sentence",
        items[1].message === "Package fontspec Error: The font \"Georgia\" cannot be found." && /Gelasio/.test(items[1].hint), JSON.stringify(items[1]));
  check("a warning has no hint", items[2].hint === undefined && items[2].add === undefined);
  eq("overfull and underfull boxes are info, a repeat counted once",
     items.slice(3).map((i) => [i.message.split(" ")[0], i.count]), [["Overfull", 1], ["Underfull", 2]]);
  eq("the tabs' counts", diagnosticCounts(items), { all: 5, error: 2, warning: 1, info: 2 });
  eq("each entry carries its lines of the log, for the opened card", items[0].excerpt, "./main.tex:9: Undefined control sequence.\nl.9 \\toprule");
  eq("a box's lines include the box", items[3].excerpt, "Overfull \\hbox (1.98949pt too wide) in paragraph at lines 87--87\n[]\\TU/lmr/m/n/10 x");
  eq("a repeat keeps the first one's", items[4].excerpt, "Underfull \\hbox (badness 10000) in paragraph at lines 90--91");
  eq("a clean compile lists nothing", [listDiagnostics(parseLog("This is pdfTeX\nOutput written on main.pdf (1 page, 9 bytes).\n")),
     diagnosticCounts([])], [[], { all: 0, error: 0, warning: 0, info: 0 }]);
}

// --------------------------------------------------------------- main document

console.log("\nwhich document Compile builds");
{
  const files = ["abstract.tex", "main.tex", "chapters/intro.tex", "xref-S.tex", "refs.bib"];
  eq("candidates are root .tex files, never xref output or a chapter",
     mainCandidates(files), ["abstract.tex", "main.tex"]);
  // The old rule compiled whatever root .tex was open, so opening the \input
  // fragment abstract.tex made it the job. The setting does not follow the
  // open file at all.
  eq("main.tex by default, whatever is open", chooseMain({ files }), "main.tex");
  eq("a saved choice wins while it exists", chooseMain({ files, saved: "abstract.tex" }), "abstract.tex");
  eq("a saved choice that is gone falls back", chooseMain({ files, saved: "old.tex" }), "main.tex");
  eq("a subdirectory document is never chosen, even if saved",
     chooseMain({ files, saved: "chapters/intro.tex" }), "main.tex");

  const pair = ["paper.tex", "supplement.tex", "macros.tex"];
  check("without main.tex and with several candidates, sources are needed", needsSources({ files: pair }));
  check("but not once a choice is saved", !needsSources({ files: pair, saved: "supplement.tex" }));
  check("nor with a single candidate", !needsSources({ files: ["resume.tex", "a.cls"] }));
  eq("the first one that declares a class wins over a fragment",
     chooseMain({ files: pair, documents: new Set(["paper.tex", "supplement.tex"]) }), "paper.tex");
  eq("a lone root .tex is the main document", chooseMain({ files: ["Resume v0.2.tex", "altacv.cls"] }), "Resume v0.2.tex");
  eq("no root .tex, no main document", chooseMain({ files: ["chapters/a.tex"] }), null);

  check("\\documentclass on a line makes a document", isDocument("% header\n\\documentclass[11pt]{article}\n"));
  check("a commented-out one does not", !isDocument("% \\documentclass{article}\n\\section{x}\n"));
  check("nor does a fragment", !isDocument("\\section{Abstract}\nText.\n"));
  eq("a chapter is found by the name \\include gives it", [
    chapterName("\\include{ch/one}\n\\include{ two.tex }", "ch/one.tex"), chapterName("\\include{ch/one}\n\\include{ two.tex }", "two.tex"),
    chapterName("\\include{./three}", "three.tex")], ["ch/one", "two.tex", "./three"]);
  eq("not one commented out, only \\input, or in a document that chooses its own", [
    chapterName("% \\include{one}", "one.tex"), chapterName("\\input{one}", "one.tex"), chapterName("\\includeonly{two}\\include{one}", "one.tex")], [null, null, null]);
  eq("a byte order mark does not end up inside the first line", new TextDecoder().decode(onlyChapter(new Uint8Array([0xef, 0xbb, 0xbf, 97]), "x")), "\\includeonly{x}a");
  eq("the job is the name without .tex", jobOf("Resume v0.2.tex"), "Resume v0.2");
}

// --------------------------------------------------------------- file operations

console.log("\nnaming, renaming and previewing files");
{
  const files = ["main.tex", "chapters/intro.tex", "chapters/sub/deep.tex", "figures/plot.png"];
  eq("a new nested path is normalized", checkNewPath(" ./chapters/two.tex ", files), "chapters/two.tex");
  const refusal = (input) => { try { checkNewPath(input, files); return null; } catch (err) { return err.message; } };
  check("an existing file is refused", /exists/.test(refusal("main.tex")));
  check("an existing folder is refused", /is a folder/.test(refusal("chapters")));
  check("a path inside a file is refused", /is a file/.test(refusal("main.tex/x.tex")));
  check("climbing out is refused", /climbs/.test(refusal("../x.tex")));
  check("an absolute path is refused", /absolute/.test(refusal("/etc/passwd")));
  check("a trailing slash is refused", /slash/.test(refusal("newdir/")));
  check("an empty name is refused", /required/.test(refusal("   ")));
  check("a . segment is refused", /"\." segment/.test(refusal("a/./b.tex")));

  eq("a file rename is one move", renames(files, "main.tex", "paper.tex"), [["main.tex", "paper.tex"]]);
  eq("a folder rename moves every file under it", renames(files, "chapters", "parts"),
     [["chapters/intro.tex", "parts/intro.tex"], ["chapters/sub/deep.tex", "parts/sub/deep.tex"]]);
  eq("a prefix that is not a folder boundary moves nothing", renames(files, "chap", "x"), []);
  eq("filesUnder respects the boundary", filesUnder(["ab/c", "a/b"], "a"), ["a/b"]);

  const buffers = new Buffers({ textOf: (s) => s.text });
  const state = { text: "x", undo: ["typed"] };
  buffers.put("old.tex", state);
  buffers.move("old.tex", "new.tex");
  check("a renamed file keeps its history under the new name", buffers.take("new.tex", "x") === state);
  check("and nothing under the old one", buffers.take("old.tex", "x") === null);

  eq("a PNG previews as an image", previewKind("figures/plot.png"), { kind: "image", type: "image/png" });
  eq("a JPEG too, case-blind", previewKind("a.JPG"), { kind: "image", type: "image/jpeg" });
  eq("a PDF figure previews as a PDF", previewKind("figures/plot.pdf"), { kind: "pdf", type: "application/pdf" });
  eq("a font has no preview", previewKind("fonts/x.ttf"), null);
  eq("a dotted folder is not an extension", previewKind("v1.png/readme"), null);
}

// --------------------------------------------------------------- guest changes

console.log("\nwhat changed behind the editor");
{
  const before = new Map([["main.tex", "1 t0"], ["old.tex", "1 t0"], ["main.pdf", "9 t0"]]);
  const after = new Map([
    ["main.tex", "1 t0"], ["main.pdf", "9 t1"], ["main.aux", "3 t1"],
    ["xref-S.tex", "2 t1"], ["figures/plot.pdf", "5 t1"]
  ]);
  const index = new Map([["main.tex", "a"], ["old.tex", "b"]]);
  eq("new and rewritten sources are changes; build outputs and main.pdf are not",
     guestChanges(before, after, { index }), {
       changed: ["figures/plot.pdf", "xref-S.tex"], removed: ["old.tex"]
     });
  eq("an unchanged scan names nothing", guestChanges(after, after, { index }), { changed: [], removed: [] });
}

console.log("\nwhich PDFs are a document's output");
{
  // The UCO thesis template: its logos, corner art and datasheet are PDFs a
  // document includes; the first project commit left every PDF out, and
  // GitHub's runner compiled without them.
  const files = ["__memoria.tex", "__memoria.pdf", "Portada/Img/logoUCO.pdf", "Portada/cover.tex",
    "HojasDeCaracteristicas/ejemplo_lm741.pdf", "logo.pdf", "Main.TEX", "main.pdf", "Portada/cover.pdf"];
  eq("only a root PDF beside a root .tex of its name is output; every other PDF is a source",
     files.filter((f) => isCompiledPdf(f, files)), ["__memoria.pdf", "main.pdf"]);
  eq("a scan's Map answers the same", isCompiledPdf("__memoria.pdf", new Map(files.map((f) => [f, ""]))), true);
}

console.log("\nwhen the machine may be stopped");
{
  // Stopping destroys the emulator, whose disk is the only copy of what the
  // branch does not hold: each way to lose work refuses, with why.
  const idle = { engine: "github" };
  eq("idle on GitHub's engine, nothing owed: it may stop", stopProblem(idle), null);
  eq("and on the tab's", stopProblem({ engine: "wasm" }), null);
  check("not while Compile runs on the machine", /choose the tab or GitHub/.test(stopProblem({ engine: "machine" })));
  check("not while it starts", /still starting/.test(stopProblem({ ...idle, starting: true })));
  check("not when boot could not read the branch's files", /were not read when the machine started/.test(stopProblem({ ...idle, known: false })));
  check("not during a compile", /compile is running/.test(stopProblem({ ...idle, compiling: true })));
  check("not during a terminal command", /terminal command/.test(stopProblem({ ...idle, terminal: true })));
  check("not while another tab holds the branch, named",
    /does not hold b \(tab-x does\)/.test(stopProblem({ ...idle, leaseWait: { branch: "b", holder: "tab-x" } })));
  check("not with an edit short of the disk", /has not reached the machine's disk/.test(stopProblem({ ...idle, unsaved: true })) &&
    /has not reached the machine's disk/.test(stopProblem({ ...idle, pending: 1 })));
  eq("not with files owed to the branch, counted", [stopProblem({ ...idle, owed: 1 }), stopProblem({ ...idle, owed: 3 })],
    ["1 file has not reached the branch", "3 files have not reached the branch"]);
  check("not with the disk changed since the sync", /changed after the last sync/.test(stopProblem({ ...idle, machineOwed: true })));
}

console.log("\na choice kept per project");
{
  const one = rememberKey(null, "gh/o/r#a");
  eq("a first key starts the list", JSON.parse(one), ["gh/o/r#a"]);
  check("and is remembered; another project's is not", rememberedKey(one, "gh/o/r#a") && !rememberedKey(one, "gh/o/r#b"));
  eq("a key again moves to the end, not twice", JSON.parse(rememberKey(rememberKey(one, "b"), "gh/o/r#a")), ["b", "gh/o/r#a"]);
  eq("past the limit the oldest go", JSON.parse(rememberKey(JSON.stringify(["a", "b", "c"]), "d", 3)), ["b", "c", "d"]);
  eq("stored text that is not a list starts again", [JSON.parse(rememberKey("{oops", "k")), JSON.parse(rememberKey('{"a":1}', "k"))], [["k"], ["k"]]);
  check("and reads as nothing remembered", !rememberedKey("{oops", "k") && !rememberedKey(null, "k") && !rememberedKey('[1,"j"]', "k"));
  const two = rememberKey(rememberKey(null, "a"), "b");
  eq("a choice taken back leaves the others", JSON.parse(forgetKey(two, "a")), ["b"]);
  check("and is no longer remembered; forgetting what is absent or broken is harmless",
    !rememberedKey(forgetKey(two, "a"), "a") && forgetKey(two, "zz") === two && forgetKey("{oops", "a") === "[]");
}

console.log("an argument never closed is placed at its brace");
{
const runawayLog = [
  "This is pdfTeX, Version 3.141592653-2.6-1.40.28 (TeX Live 2026) (preloaded format=pdflatex 2026.1.1)",
  "(./main.tex",
  "Runaway argument?",
  "\\pgfmathtruncatemacro {\\az }{35+10*\\k }\\begin {figure}[H] \\centering \\ETC.",
  "! File ended while scanning use of \\pgffor@collectargument.",
  "<inserted text> ",
  "                \\par ",
  "<*> main.tex",
  "            ",
  "I suspect you have forgotten a `}', causing me",
  "to read past where you wanted me to stop.",
  "",
  "! Emergency stop.",
  "<*> main.tex",
  "            ",
  "*** (job aborted, no legal \\end found)",
  "",
  "!  ==> Fatal error occurred, no output PDF file produced!",
  ""
].join("\n");
// The compile benchmark's shape: a \foreach whose body is never closed.
const runawaySource = "\\documentclass{article}\n\\begin{document}\nText {with} \\{braces\\} % and a { in a comment\n" +
  "\\verb|{| and \\verb*+}+\n\\begin{verbatim}\n{ open in verbatim\n\\end{verbatim}\n" +
  "\\foreach \\k in {1,...,3}{%\n  \\begin{figure}\\caption{\\k}\\end{figure}\n\\fi\n\\end{document}\n";
  const log = parseLog(runawayLog);
  eq("the runaway's file is the one to read", diagnosticSources(log, "main.tex"), ["main.tex"]);
  eq("nothing to read for a log without one", diagnosticSources(parseLog("! Undefined control sequence.\nl.3 \\foo\n"), "main.tex"), []);
  const without = listDiagnostics(log, { main: "main.tex" });
  check("without the text, where TeX stopped", without[0].line == null && /before the file ends/.test(without[0].hint), JSON.stringify(without[0]));
  const placed = listDiagnostics(log, { main: "main.tex", sources: new Map([["main.tex", runawaySource]]) });
  check("with it, at the brace's line, its hint naming it", placed[0].line === 8 && placed[0].file === "main.tex" &&
    /line 8/.test(placed[0].hint) && placed[0].severity === "error", JSON.stringify(placed[0]));
  eq("and the other errors as they were", placed.slice(1).map((d) => d.message), without.slice(1).map((d) => d.message));
}

console.log("text that will be written back");
{
  const bytes = new TextEncoder().encode("\ufeffM\u00fcller\r\n");
  check("is read as it is, byte order mark and line endings kept", new TextEncoder().encode(editableText("a.bib", bytes)).join() === bytes.join());
  let said = "";
  try { editableText("old.bib", Uint8Array.from([0x4d, 0xfc, 0x6c])); } catch (err) { said = err.message; }
  check("and refused when it is not UTF-8, which would lose its accents", said.includes("old.bib is not UTF-8 text"), said);
}

console.log("an edit the page makes in the editor");
{
  // A CodeMirror view as far as applyEdit() reads one: the state's document
  // is another object once it changed, and the same one when a change filter
  // dropped the change.
  const fakeView = ({ readOnly = false, filtered = false } = {}) => {
    const v = { state: { readOnly, doc: { text: "old" } }, dispatched: 0 };
    v.dispatch = (spec) => { v.dispatched++; if (!filtered) v.state = { ...v.state, doc: { text: spec.changes.insert } }; };
    return v;
  };
  const edit = { changes: { from: 0, to: 3, insert: "new" } };
  const plain = fakeView();
  check("is made, and said to be", applyEdit(plain, edit) === true && plain.state.doc.text === "new");
  const readOnly = fakeView({ readOnly: true });
  check("not in a read-only state, which a dispatch would pass", applyEdit(readOnly, edit) === false && readOnly.dispatched === 0);
  const stopping = fakeView({ filtered: true });
  check("and one a change filter dropped is said not to be made", applyEdit(stopping, edit) === false && stopping.state.doc.text === "old");
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
