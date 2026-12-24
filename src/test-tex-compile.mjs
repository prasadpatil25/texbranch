// Tests for the compile chain's decisions, against a scripted guest.
//
// What is under test is not pdflatex -- the spike measured that -- but when
// this code decides to run another pass, when it runs bibtex, which engine the
// compiler setting selects, and when it stops. The logs the guest hands back
// are the real fixtures from testdata/tex, so the decisions are made against
// output the compiler actually produced: a document whose only fault is
// undefined citations exits 0, and the chain has to notice anyway.
//
// Run with: node src/test-tex-compile.mjs

import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compile, upToDate, passSummary, BIB_AUXES } from "./tex/compile.js";
import { labelsFromAux, xrefFile } from "./tex/xref.js";
import { tar } from "./tex/archive.js";
import { parseOwnerMap } from "./tex/packages.js";
import { cancellable } from "./guest/runner.js";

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
function fixture(name) {
  return new TextEncoder().encode(readFileSync(new URL(`./testdata/tex/${name}`, import.meta.url), "utf8"));
}

/** The 9p side, with whatever the guest is expected to hand back. */
function fakeEmulator(assets) {
  const files = new Map();
  return {
    files,
    create_file: async (name, bytes) => { files.set(name, bytes); },
    read_file: async (name) => {
      if (!files.has(name)) throw new Error(`not in the share: ${name}`);
      return files.get(name);
    },
    assets
  };
}

/**
 * The words of a command, the way the guest's shell would split them: single
 * quotes group what is inside, everything else splits on whitespace. The file
 * helpers quote every path, so a path with spaces comes out of this whole.
 * No fixture name contains a literal quote, so the escaped-quote dance does
 * not appear here (the commands that go through alpine's `inside` carry it,
 * but those are never parsed, only prefix-matched).
 */
function words(command) {
  const out = [];
  const re = /'([^']*)'|(\S+)/g;
  let match;
  while ((match = re.exec(command))) out.push(match[1] !== undefined ? match[1] : match[2]);
  return out;
}

/** The project file a `test -f` names, as the assets map keys it. */
function tested(command) {
  const match = command.match(/^test -f '\/disk\/project\/(.+)'$/);
  return match ? match[1] : null;
}

/**
 * A guest whose replies route by the file being copied. The compile chain
 * pulls artifacts the same way for every one of them: test -f, cp to the
 * share, rm. Whichever file the cp names decides which bytes the share
 * receives, which is how the emulator learns what the guest "produced".
 */
function scriptedGuest(replies, emulator) {
  const seen = [];
  // Every project file a readMany() asked for, in order, found or not; and
  // the names each one asked for together.
  const tarred = [];
  const tarCalls = [];
  const run = async (command) => {
    const bare = command.replace(/; echo rc=\$\?$/, "");
    seen.push(bare);
    const echoed = bare.match(/.{1,80}/g).join("\n");

    // The guest's own file moves are answered from the fake disk, which is
    // the assets map: `find` lists what is on it (the redirect onto the share
    // is the shell's doing, as on the real guest), a cp to the share hands
    // over the asset its path names, and a cp from the share lands in the
    // assets under its project path.
    const argv = words(bare);
    // The import scan: find's sources through grep, matching lines into the
    // share, the way importLines() in src/tex/files.js asks for them.
    if (argv[0] === "find" && argv.includes("-exec") && argv.includes("grep") && argv.includes(">")) {
      const share = argv[argv.indexOf(">") + 1].slice("/mnt/".length);
      const pattern = new RegExp(argv[argv.indexOf("-hE") + 1].replace(/^\\\\/, "\\\\"));
      const lines = Object.entries(emulator.assets)
        .filter(([name]) => /\.(tex|sty|cls)$/.test(name))
        .flatMap(([, bytes]) => new TextDecoder().decode(bytes).split("\n"))
        .filter((line) => pattern.test(line));
      emulator.files.set(share, new TextEncoder().encode(lines.join("\n")));
      return `${echoed}\nrc=0`;
    }
    if (argv[0] === "find" && argv[1] === "/disk/project" && argv.includes(">")) {
      const share = argv[argv.indexOf(">") + 1].slice("/mnt/".length);
      emulator.files.set(share, new TextEncoder().encode(Object.keys(emulator.assets).join("\n")));
      return `${echoed}\nrc=0`;
    }
    if (argv[0] === "cp" && argv[1].startsWith("/disk/project/") && argv[2].startsWith("/mnt/")) {
      const name = argv[1].slice("/disk/project/".length);
      if (emulator.assets[name]) emulator.files.set(argv[2].slice("/mnt/".length), emulator.assets[name]);
    }
    // files.readMany(): the named files the fake disk has, tarred into the
    // share, the way busybox answers `tar -c -T` (a missing name is left out).
    if (argv[0] === "tar" && argv[1] === "-c") {
      const share = (flag) => argv[argv.indexOf(flag) + 1].slice("/mnt/".length);
      const names = new TextDecoder().decode(emulator.files.get(share("-T"))).split("\n").filter(Boolean);
      const project = names.filter((name) => name.startsWith("project/")).map((name) => name.slice("project/".length));
      tarred.push(...project);
      tarCalls.push(project);
      emulator.files.set(share("-f"), tar(project.filter((name) => emulator.assets[name])
        .map((name) => ({ path: `project/${name}`, bytes: emulator.assets[name] }))));
      return `${echoed}\nrc=0`;
    }
    if (argv[0] === "mkdir" && argv.includes("&&")) {
      const at = argv.indexOf("cp");
      const target = argv[at + 2].slice("/disk/project/".length);
      emulator.assets[target] = emulator.files.get(argv[at + 1].split("/").pop());
    }

    let reply = "";
    let code = 0;
    for (const [pattern, value] of replies) {
      if (!pattern.test(bare)) continue;
      const resolved = typeof value === "function" ? value(bare, seen) : value;
      if (Array.isArray(resolved)) [reply, code] = resolved;
      else reply = resolved;
      break;
    }

    const body = [echoed, reply].filter(Boolean).join("\n");
    return `${body}\nrc=${code}`;
  };
  run.seen = seen;
  run.tarred = tarred;
  run.tarCalls = tarCalls;
  return run;
}

const warnLog = fixture("warn.log");       // citations undefined, exit 0
const cleanLog = new TextEncoder().encode(
  "This is pdfTeX, Version 3.141592653-2.6-1.55.0 (TeX Live 2024)\n" +
  "Output written on main.pdf (12 pages, 270123 bytes).\n"
);
// What the latex engine writes: the banner says latex, and the output line
// names a DVI -- the log parser has to read pages from either shape.
const dviLog = new TextEncoder().encode(
  "This is pdfTeX, Version 3.141592653-2.6-1.55.0 (TeX Live 2024) (preloaded format=latex)\n" +
  "Output written on main.dvi (1 page, 232 bytes).\n"
);
const errLog = fixture("err.log");         // a hard error, still writes a PDF
const missingLog = new TextEncoder().encode(  // a package the document needs is not installed
  "! LaTeX Error: File `newpkg.sty' not found.\n" +
  "\n" +
  "! ==> Fatal error occurred, no output PDF file produced!\n"
);

// ------------------------------------------------------- the paper's cycle

console.log("\na document with citations settles in two passes and a bibtex");
{
  const emulator = fakeEmulator({ "main.log": warnLog, "main.pdf": new TextEncoder().encode("%PDF-1.5\n") });
  const guest = scriptedGuest([
    [/pdflatex/, ["", 0]],
    // The bibliography scan: the .aux records citations and its own .bibdata.
    [/^sh '\/mnt\/script-[^']*' '\/disk\/project' '[^']*' > /, (bare) => {
      const m = String(bare).match(/> '([^']+)'/);
      emulator.files.set(m[1].slice("/mnt/".length), new TextEncoder().encode("cite:main\nbib:main\n"));
      return ["", 0];
    }],
    // Bibtex is what turns the next pass's log into a clean one, so the
    // fixture swaps at exactly that moment -- which is also when a real run's
    // citations clear.
    [/bibtex/, () => { emulator.assets["main.log"] = cleanLog; return ["", 0]; }],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);

  const steps = [];
  const result = await compile(guest, emulator, { onStep: (e) => steps.push(e.type) });

  eq("two passes, not four", result.passes.length, 2);
  eq("bibtex ran between them", result.bibtex && result.bibtex.ran, true);
  // The log that comes back is the last pass's: citations resolved, which is
  // what converged means.
  eq("the final log has no undefined citations left", result.log.citations.length, 0);
  eq("pages came through", result.log.pages, 12);
  check("the PDF round-tripped", new TextDecoder().decode(result.pdf).startsWith("%PDF"));
  eq("no synctex was written", result.synctex, null);
  eq("and it is considered finished", result.converged, true);
  eq("the passes stopped because nothing was owed", result.stopped, "settled");
  eq("the steps say what happened", steps.filter((t) => t === "pass").length, 2);
  check("bibtex was one of them", steps.includes("bibtex"));

  const pdflatexCommands = guest.seen.filter((c) => c.includes("pdflatex"));
  check("pdflatex ran inside the chroot", pdflatexCommands.every((c) => c.startsWith("chroot /disk")));
  check("with nonstopmode and synctex",
        pdflatexCommands.every((c) => c.includes("-interaction=nonstopmode -synctex=1")));
  // The transcript is the .log on the disk; the console copy is bytes over
  // the serial line at ~56 KB/s (spikes/tex/compile-cost.mjs), so it is
  // discarded on every pass.
  check("and stdout discarded rather than piped to the console",
        pdflatexCommands.every((c) => c.includes("> /dev/null")));
  // Short against the console: a line past 900 bytes wedges the shell, and
  // what a command answers on the console must fit the 400-character tail
  // after its echo. prepare() is the longest, its read-back digests included.
  check("every console line stayed short", guest.seen.every((c) => c.length < 300));
  eq("a project with no xref convention writes no xref files", result.xrefs, []);
  check("and never probes the other documents", guest.seen.every((c) => !/-newer/.test(c)));
}

// ------------------------------------------------------------- two documents

console.log("\na cross-referencing pair: compiling one document builds the other first");
{
  const mainSource = new TextEncoder().encode(
    "\\makeatletter\n" +
    "\\newcommand{\\Sref}[1]{\\@ifundefined{xr@S@#1}{\\textbf{??}}{\\@nameuse{xr@S@#1}}}\n" +
    "\\makeatother\n" +
    "\\InputIfFileExists{xref-supplement.tex}{}{}\n"
  );
  const supplementSource = new TextEncoder().encode(
    "\\makeatletter\n" +
    "\\newcommand{\\Mref}[1]{\\@ifundefined{xr@M@#1}{\\textbf{??}}{\\@nameuse{xr@M@#1}}}\n" +
    "\\makeatother\n" +
    "\\InputIfFileExists{xref-main.tex}{}{}\n"
  );
  const assets = {
    "repo-as-root-disk.tex": mainSource,
    "supplement.tex": supplementSource,
    "repo-as-root-disk.log": cleanLog,
    "repo-as-root-disk.aux": new TextEncoder().encode(
      "\\newlabel{sec:loop}{{VII}{12}{The Loop}{section.7}{}}\n"),
    "repo-as-root-disk.pdf": new Uint8Array([1]),
    "supplement.log": cleanLog,
    "supplement.aux": new TextEncoder().encode(
      "\\newlabel{sup:capabilities}{{S-XIV}{9}{Provider Capabilities}{section.14}{}}\n"),
    "supplement.pdf": new Uint8Array([1])
  };
  const emulator = fakeEmulator({ ...assets });
  const guest = scriptedGuest([
    [/pdflatex/, ["", 0]],
    [/^grep -q .*citation/, ["", 1]],
    [/-newer/, () => emulator.assets["xref-supplement.tex"] ? ["xref-supplement.tex", 0] : ["", 1]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);

  const steps = [];
  const result = await compile(guest, emulator,
    { job: "repo-as-root-disk", onStep: (e) => steps.push(e) });

  const build = steps.find((e) => e.type === "xref-build");
  eq("the stale dependency is announced before the passes",
     build && [build.job, build.file], ["supplement", "xref-supplement.tex"]);
  check("the supplement's pass is tagged with its document",
        steps.some((e) => e.type === "pass" && e.dependency === "supplement"));
  eq("and does not count as one of this document's passes", result.passes.length, 1);
  check("pdflatex ran for both documents",
        guest.seen.some((c) => c.includes("pdflatex") && c.includes("supplement.tex")) &&
        guest.seen.some((c) => c.includes("pdflatex") && c.includes("repo-as-root-disk.tex")));

  const written = new TextDecoder().decode(emulator.assets["xref-supplement.tex"] || new Uint8Array());
  check("the supplement wrote its labels for the main text",
        written.includes("\\def\\csname xr@S@sup:capabilities\\endcsname{S-XIV}"), written);
  const back = new TextDecoder().decode(emulator.assets["xref-main.tex"] || new Uint8Array());
  check("the main text wrote its labels for the supplement, under its alias",
        back.includes("xr@M@sec:loop\\endcsname{VII}"), back);
  eq("the outer compile reports its own write",
     result.xrefs.map((x) => x.file), ["xref-main.tex"]);
}

console.log("\nan xref file newer than the document it comes from is not rebuilt");
{
  const emulator = fakeEmulator({
    "repo-as-root-disk.tex": new TextEncoder().encode(
      "\\makeatletter\n\\newcommand{\\Sref}[1]{\\@ifundefined{xr@S@#1}{}{}}\n\\makeatother\n" +
      "\\InputIfFileExists{xref-supplement.tex}{}{}\n"),
    "supplement.tex": new TextEncoder().encode(
      "\\makeatletter\n\\newcommand{\\Mref}[1]{\\@ifundefined{xr@M@#1}{}{}}\n\\makeatother\n" +
      "\\InputIfFileExists{xref-main.tex}{}{}\n"),
    "repo-as-root-disk.log": cleanLog,
    "repo-as-root-disk.aux": new TextEncoder().encode(
      "\\newlabel{sec:loop}{{VII}{12}{The Loop}{section.7}{}}\n"),
    "repo-as-root-disk.pdf": new Uint8Array([1]),
    "xref-supplement.tex": new TextEncoder().encode("% current\n")
  });
  const guest = scriptedGuest([
    [/pdflatex/, ["", 0]],
    [/^grep -q .*citation/, ["", 1]],
    [/-newer/, ["xref-supplement.tex", 0]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);

  const steps = [];
  const result = await compile(guest, emulator,
    { job: "repo-as-root-disk", onStep: (e) => steps.push(e) });

  check("no nested compile ran",
        guest.seen.every((c) => !(c.includes("pdflatex") && c.includes("supplement.tex"))));
  check("no build step was announced", !steps.some((e) => e.type === "xref-build"));
  eq("but the main text's own labels still travel",
     result.xrefs.map((x) => x.file), ["xref-main.tex"]);
  eq("the supplement's file was left alone",
     new TextDecoder().decode(emulator.assets["xref-supplement.tex"]), "% current\n");
  // Newer than its source is not enough: the file must also be that
  // document's. One written from a project's own main.tex under the same
  // name was taken for current, and its numbers were the wrong ones.
  const fresh = guest.seen.find((c) => /-newer/.test(c));
  check("current means newer than the source and written from its .aux",
        fresh.includes("-newer '/disk/project/supplement.tex'") &&
        fresh.includes("head -n 1 '/disk/project/xref-supplement.tex' | grep -qF 'Generated from supplement.aux '"), fresh);
}

console.log("\na dependency that will not build does not stop the document");
{
  const emulator = fakeEmulator({
    "repo-as-root-disk.tex": new TextEncoder().encode(
      "\\makeatletter\n\\newcommand{\\Sref}[1]{\\@ifundefined{xr@S@#1}{}{}}\n\\makeatother\n" +
      "\\InputIfFileExists{xref-supplement.tex}{}{}\n"),
    "supplement.tex": new TextEncoder().encode(
      "\\makeatletter\n\\newcommand{\\Mref}[1]{\\@ifundefined{xr@M@#1}{}{}}\n\\makeatother\n" +
      "\\InputIfFileExists{xref-main.tex}{}{}\n"),
    "repo-as-root-disk.log": cleanLog,
    "repo-as-root-disk.aux": new TextEncoder().encode(
      "\\newlabel{sec:loop}{{VII}{12}{The Loop}{section.7}{}}\n"),
    "repo-as-root-disk.pdf": new Uint8Array([1])
  });
  const guest = scriptedGuest([
    // The supplement's engine is on strike; the main text's is not.
    [/pdflatex/, (bare) => ["", bare.includes("supplement.tex") ? 127 : 0]],
    [/^grep -q .*citation/, ["", 1]],
    [/-newer/, ["", 1]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);

  const steps = [];
  const result = await compile(guest, emulator,
    { job: "repo-as-root-disk", onStep: (e) => steps.push(e) });

  const failure = steps.find((e) => e.type === "xref-failed");
  check("the refusal is on the record", failure && failure.job === "supplement" &&
        failure.file === "xref-supplement.tex");
  check("with the reason the engine gave", failure && /not installed/.test(failure.message || ""),
        failure && failure.message);
  eq("and the main text still compiled", result.passes.length, 1);
  eq("converged on its own", result.converged, true);
  eq("its own labels still traveled",
     result.xrefs.map((x) => x.file), ["xref-main.tex"]);
  eq("but no impossible file appeared",
     emulator.assets["xref-supplement.tex"], undefined);
}

console.log("\na document with no bibliography needs no bibtex");
{
  const emulator = fakeEmulator({ "main.log": cleanLog, "main.pdf": new Uint8Array([1]) });
  const guest = scriptedGuest([
    [/pdflatex/, ["", 0]],
    [/^grep -q .*citation/, ["", 1]],     // aux records nothing
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);

  const result = await compile(guest, emulator, {});
  eq("one pass is enough", result.passes.length, 1);
  eq("bibtex never ran", result.bibtex, null);
  eq("converged", result.converged, true);
  check("no bibtex was even mentioned", guest.seen.every((c) => !c.includes("bibtex")));
}

// ------------------------------------------------------------ errors stop early

console.log("\na hard error stops after the pass that found it");
{
  const emulator = fakeEmulator({ "main.log": errLog, "main.pdf": new Uint8Array([1]) });
  const guest = scriptedGuest([
    [/pdflatex/, ["", 1]],
    [/^grep -q .*citation/, ["", 1]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);

  const result = await compile(guest, emulator, {});
  eq("one pass", result.passes.length, 1);
  eq("the error was read", result.log.errors.length, 1);
  eq("and stopped the passes", result.stopped, "error");
  eq("error's line number", result.log.errors[0].line, 4);
  eq("not converged", result.converged, false);
  check("but the PDF it still wrote came back", result.pdf instanceof Uint8Array);
  check("a pass runs on past its errors unless asked to stop",
        guest.seen.filter((c) => c.includes("pdflatex")).every((c) => !c.includes("-halt-on-error")));
}

console.log("\nan error does not cost the document its citations");
{
  // The pass wrote its pages past the error, and its .aux asks for bibtex:
  // the next pass is what typesets them, as GitHub's latexmk -f runs it.
  const failing = new TextEncoder().encode(new TextDecoder().decode(errLog) +
    "\nLaTeX Warning: Citation `knuth' on page 1 undefined on input line 9.\n\nOutput written on main.pdf (1 page, 9123 bytes).\n");
  const digest = (n) => String(n).repeat(32);
  const first = toolGuest((call) => (call === 0 ? { aux: digest(1) } : call === 1 ? { bbl: digest(2) } : { aux: digest(3), bbl: digest(2) }),
    { log: failing, citations: true, auxBefore: digest(3) });
  const result = await compile(first.guest, first.emulator, {});
  check("bibtex ran, and a pass after it", result.bibtex?.ran && result.passes.length > 1, JSON.stringify(result.passes));
  eq("which stopped at the error, once nothing it reads moved", result.stopped, "error");
  eq("not converged", result.converged, false);
  const halted = toolGuest({ bbl: digest(2) }, { log: failing, citations: true });
  eq("stop on first error is still one pass", (await compile(halted.guest, halted.emulator, { haltOnError: true })).passes.length, 1);
  const pageless = new TextEncoder().encode(new TextDecoder().decode(errLog).replace(/^Output written.*$/gm, ""));
  const noPages = toolGuest((call) => ({ bbl: digest(call) }), { log: pageless, citations: true });
  eq("and so is an error that left no pages", (await compile(noPages.guest, noPages.emulator, {})).passes.length, 1);
}

console.log("\nstop on first error");
{
  const emulator = fakeEmulator({ "main.log": errLog, "main.pdf": new Uint8Array([1]) });
  const guest = scriptedGuest([
    [/pdflatex/, ["", 1]],
    [/^grep -q .*citation/, ["", 1]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);
  const result = await compile(guest, emulator, { haltOnError: true });
  const passes = guest.seen.filter((c) => c.includes("pdflatex -interaction"));
  check("every pass is told to stop at its first error",
        passes.length > 0 && passes.every((c) => c.includes("-interaction=nonstopmode -synctex=1 -halt-on-error")), passes.join(" | "));
  eq("and the error is read as before", [result.passes.length, result.log.errors.length], [1, 1]);
}

console.log("\na failed compile asks the machine about the programs it ran");
{
  // The log says a program ran through shell escape, never whether the shell
  // found it; after a compile that failed, the chain asks the machine
  // (shellPrograms() in files.js), and only about those programs.
  const ran = (log, record) => new TextEncoder().encode(new TextDecoder().decode(log) + record);
  const allowed = "runsystem(latexminted batch x)...executed safely (allowed).\n\n";
  const answer = "latexminted\t\t/usr/share/texmf-dist/scripts/minted/latexminted.py\tpython3\t0\n";
  const setup = (log, code) => {
    const emulator = fakeEmulator({ "main.log": log, "main.pdf": new Uint8Array([1]) });
    const guest = scriptedGuest([
      [/pdflatex/, ["", code]],
      [/^grep -q .*citation/, ["", 1]],
      [/^sh '\/mnt\/script-.*'latexminted'/, (bare) => {
        const argv = words(bare);
        emulator.files.set(argv[argv.indexOf(">") + 1].slice("/mnt/".length), new TextEncoder().encode(answer));
        return ["", 0];
      }],
      [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
    ], emulator);
    return { emulator, guest };
  };
  const asks = (guest) => guest.seen.filter((c) => /^sh '\/mnt\/script-.*'latexminted'/.test(c)).length;

  const failed = setup(ran(errLog, allowed), 1);
  const result = await compile(failed.guest, failed.emulator, {});
  eq("the machine's answer comes back with the result",
     result.programs.map((p) => [p.program, p.path, p.script, p.interpreter, p.interpreterFound]),
     [["latexminted", null, "/usr/share/texmf-dist/scripts/minted/latexminted.py", "python3", false]]);
  eq("asked once", asks(failed.guest), 1);

  const clean = setup(ran(cleanLog, allowed), 0);
  const worked = await compile(clean.guest, clean.emulator, {});
  eq("a compile that worked asks nothing", [asks(clean.guest), worked.programs], [0, []]);

  const off = setup(ran(errLog, "runsystem(latexminted batch x)...disabled.\n\n"), 1);
  const refused = await compile(off.guest, off.emulator, {});
  eq("nor one whose programs TeX never ran", [asks(off.guest), refused.programs], [0, []]);
}

console.log("\nthe engine being missing says so");
{
  const emulator = fakeEmulator({});
  const guest = scriptedGuest([[/pdflatex/, ["", 127]]], emulator);
  let threw = null;
  try { await compile(guest, emulator, {}); } catch (err) { threw = err; }
  check("a clear message rather than a mystery", threw && /not installed/.test(threw.message), threw && threw.message);
}

// ------------------------------------------------- the compiler is a setting

console.log("\nthe compiler setting decides which engine runs");
{
  const emulator = fakeEmulator({ "main.log": cleanLog, "main.pdf": new Uint8Array([1]) });
  const guest = scriptedGuest([
    [/lualatex/, ["", 0]],
    [/^grep -q .*citation/, ["", 1]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);

  const result = await compile(guest, emulator, { compiler: "lualatex" });
  eq("the result names the compiler", result.compiler, "lualatex");
  eq("one pass", result.passes.length, 1);
  check("lualatex ran, with the same flags pdflatex gets",
        guest.seen.some((c) => c.includes("lualatex -interaction=nonstopmode -synctex=1")));
  check("pdflatex never ran", guest.seen.every((c) => !c.includes("pdflatex")));
}

console.log("\nlatex writes a DVI, and dvipdfmx turns it into the PDF Overleaf promises");
{
  const emulator = fakeEmulator({ "main.log": dviLog, "main.dvi": new Uint8Array([0xd7, 0x01]) });
  const guest = scriptedGuest([
    [/&& latex /, ["", 0]],
    [/^grep -q .*citation/, ["", 1]],
    [/dvipdfmx/, () => {
      emulator.assets["main.pdf"] = new TextEncoder().encode("%PDF-1.5\n");
      return ["", 0];
    }],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);

  const steps = [];
  const result = await compile(guest, emulator, { compiler: "latex", onStep: (e) => steps.push(e) });

  eq("the result names the compiler", result.compiler, "latex");
  eq("pages came from the DVI's log", result.log.pages, 1);
  check("latex ran instead of pdflatex",
        guest.seen.some((c) => c.includes("&& latex -interaction=nonstopmode -synctex=1")) &&
        guest.seen.every((c) => !c.includes("pdflatex")));
  check("the DVI came back as an artifact",
        result.dvi instanceof Uint8Array && result.dvi.length === 2);
  check("and the PDF is what the conversion wrote",
        result.pdf && new TextDecoder().decode(result.pdf).startsWith("%PDF"));
  const convert = steps.find((e) => e.type === "convert");
  eq("the conversion is on the record", convert && convert.code, 0);
  eq("with the engine that did it", convert && convert.engine, "dvipdfmx");
}

console.log("\nwithout dvipdfmx the DVI is the artifact, and a stale PDF is not passed off");
{
  const emulator = fakeEmulator({
    "main.log": dviLog,
    "main.dvi": new Uint8Array([0xd7, 0x01]),
    "main.pdf": new TextEncoder().encode("%PDF-left-over")   // an earlier engine's output
  });
  const guest = scriptedGuest([
    [/&& latex /, ["", 0]],
    [/^grep -q .*citation/, ["", 1]],
    [/dvipdfmx/, ["", 127]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);

  const steps = [];
  const result = await compile(guest, emulator, { compiler: "latex", onStep: (e) => steps.push(e) });

  eq("there is no PDF", result.pdf, null);
  check("the DVI is the artifact", result.dvi instanceof Uint8Array);
  const convert = steps.find((e) => e.type === "convert");
  eq("the failed conversion is reported", convert && convert.code, 127);
  eq("with the engine that was missing", convert && convert.engine, "dvipdfmx");
  eq("and the result carries both, for the page to say which it was",
     [result.convert.code, result.convert.engine], [127, "dvipdfmx"]);
}
{
  // A converter that is there and fails is not one that is missing: its exit
  // code and its own words come back, where the page said "not installed".
  const emulator = fakeEmulator({ "main.log": dviLog, "main.dvi": new Uint8Array([0xd7, 0x01]) });
  const guest = scriptedGuest([
    [/&& latex /, ["", 0]],
    [/^grep -q .*citation/, ["", 1]],
    [/dvipdfmx/, ["dvipdfmx:fatal: Cannot proceed without .vf or \"physical\" font for PDF output...", 1]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);
  const result = await compile(guest, emulator, { compiler: "latex" });
  eq("a converter that failed says so, with its exit code", [result.pdf, result.convert.code, result.convert.engine], [null, 1, "dvipdfmx"]);
  check("and its own words", /Cannot proceed without \.vf/.test(result.convert.output), result.convert.output);
}

console.log("\na compiler name that is not one of the four never reaches the shell");
{
  const emulator = fakeEmulator({});
  const guest = scriptedGuest([], emulator);
  let threw = null;
  try { await compile(guest, emulator, { compiler: "xelatex; rm -rf /" }); }
  catch (err) { threw = err; }
  check("refused before anything was sent", threw instanceof Error, threw && threw.message);
  eq("nothing reached the console", guest.seen, []);
  check("the refusal names the choices",
        threw && /pdflatex, latex, xelatex, lualatex/.test(threw.message), threw && threw.message);
}

console.log("\nan engine this machine lacks is named, not guessed at");
{
  const emulator = fakeEmulator({});
  const guest = scriptedGuest([[/xelatex/, ["", 127]]], emulator);
  let threw = null;
  try { await compile(guest, emulator, { compiler: "xelatex" }); } catch (err) { threw = err; }
  check("the message names xelatex",
        threw && /^xelatex is not installed/.test(threw.message), threw && threw.message);
}

console.log("\nsynctex comes back parsed when it exists");
{
  const gz = readFileSync(new URL("./testdata/tex/warn.synctex.gz", import.meta.url));
  const emulator = fakeEmulator({
    "main.log": cleanLog,
    "main.pdf": new Uint8Array([1]),
    "main.synctex.gz": new Uint8Array(gz)
  });
  const guest = scriptedGuest([
    [/pdflatex/, ["", 0]],
    [/^grep -q .*citation/, ["", 1]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);

  const result = await compile(guest, emulator, {});
  check("the document parsed", result.synctex && result.synctex.anchors.length > 0);
}

console.log("\nthe job name cannot reach the shell");
{
  const emulator = fakeEmulator({});
  const guest = scriptedGuest([], emulator);
  let threw = null;
  try { await compile(guest, emulator, { job: "main; rm -rf /" }); }
  catch (err) { threw = err; }
  check("refused before anything was sent", threw instanceof Error);
  eq("nothing reached the console", guest.seen, []);
}

console.log("\na job name with spaces and dots compiles as itself");
{
  // The old rule took letters, digits, dashes and underscores, and the app
  // compiled main.tex instead of "Resume v0.2.tex". It predated the command
  // quoting; a measured guest run compiled the name with pdflatex, xelatex
  // and bibtex from the shell, artifacts under the same name, so the chain
  // now carries it as one quoted word everywhere it builds a command.
  const emulator = fakeEmulator({
    "Resume v0.2.tex": new TextEncoder().encode("\\documentclass{article}\n"),
    "Resume v0.2.log": cleanLog,
    "Resume v0.2.pdf": new TextEncoder().encode("%PDF-1.5\n")
  });
  const guest = scriptedGuest([
    [/pdflatex/, ["", 0]],
    [/^grep -q .*citation/, ["", 1]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);

  const result = await compile(guest, emulator, { job: "Resume v0.2" });
  const pass = guest.seen.find((c) => c.includes("pdflatex"));
  // Inside `inside` the command is single-quoted for sh -c, so the helper's
  // quotes arrive escaped: a whole word is `'\''Resume v0.2.tex'\''`. An
  // unquoted name would arrive as two words and fail this.
  check("the engine gets the name as one quoted word",
        pass && pass.includes("'\\''Resume v0.2.tex'\\''"), pass);
  eq("the PDF comes back under the user's own name",
     new TextDecoder().decode(result.pdf), "%PDF-1.5\n");
  eq("the result names the job", result.job, "Resume v0.2");
  eq("one pass settled it", result.passes.length, 1);
  check("the xref scan reads a source the old alphabet skipped",
        guest.tarred.includes("Resume v0.2.tex"), JSON.stringify(guest.tarred));

  for (const bad of ["a/b", "-dash", "main.tex", "a\nb"]) {
    let threw = null;
    try { await compile(guest, emulator, { job: bad }); } catch (err) { threw = err; }
    check(`still refused before any command: ${JSON.stringify(bad)}`, threw instanceof Error);
  }
}

// ------------------------------------------------ installing what is missing

console.log("\nimports the document declares are installed before the first pass");
{
  const emulator = fakeEmulator({
    "main.tex": new TextEncoder().encode("\\documentclass{article}\n\\usepackage[ngerman]{babel}\n"),
    "main.log": cleanLog,
    "main.pdf": new Uint8Array([1])
  });
  const guest = scriptedGuest([
    [/pdflatex/, ["", 0]],
    [/^grep -q .*citation/, ["", 1]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);

  const calls = [];
  const steps = [];
  const result = await compile(guest, emulator, {
    autoInstall: {
      map: parseOwnerMap("babel.sty texmf-dist-latex-base texmf-dist-langgerman\n"),
      install: async (names) => { calls.push(names); return { added: ["texmf-dist-latex-base"] }; }
    },
    onStep: (e) => steps.push(e)
  });

  eq("the install came before the first pass", calls, [["texmf-dist-latex-base"]]);
  eq("so one pass settled it", result.passes.length, 1);
  eq("recorded against pass zero", result.installs.map((i) => i.pass), [0]);
  eq("the import is the reason, first owner the package",
     result.installs[0].reasons, { "texmf-dist-latex-base": ["babel"] });
  eq("and the pass itself needed no retries", result.passes[0].attempts, 1);
  check("an installed event was emitted", steps.some((e) => e.type === "installed"));
  eq("pdflatex ran exactly once", guest.seen.filter((c) => c.includes("pdflatex")).length, 1);
  // The import plan and the xref scan both read the document; the second
  // reuses the first, and every root source comes in the same one command.
  eq("and the document was read out once, for the plan and the xref scan alike",
     guest.tarred.filter((name) => name === "main.tex").length, 1);
  check("by no cp of its own", !guest.seen.some((c) => /^cp '\/disk\/project\/main\.tex'/.test(c)));
}

console.log("\na preamble format rides every pass");
{
  const emulator = fakeEmulator({ "main.tex": new TextEncoder().encode("\\documentclass{article}\n"),
    "main.log": cleanLog, "main.pdf": new Uint8Array([1]) });
  const guest = scriptedGuest([
    [/pdflatex/, ["", 0]],
    [/^grep -q .*citation/, ["", 1]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);
  const result = await compile(guest, emulator, { format: "/run/rrd-fmt/pre-1" });
  const pass = guest.seen.find((c) => c.includes("pdflatex"));
  check("the pass loads the format", pass.includes(`-fmt='\\''/run/rrd-fmt/pre-1'\\''`), pass);
  eq("and the result says it was used and kept", result.format, { used: true, rejected: false });
}
{
  // A package that does not survive a dump: the pass with the format fails,
  // the same pass without it is clean. The format is what was wrong.
  let withFormat = 0;
  const emulator = fakeEmulator({ "main.tex": new TextEncoder().encode("\\documentclass{article}\n"),
    "main.pdf": new Uint8Array([1]) });
  emulator.assets["main.log"] = cleanLog;
  const guest = scriptedGuest([
    [/pdflatex/, (cmd) => {
      const fmt = cmd.includes("-fmt=");
      if (fmt) withFormat++;
      emulator.assets["main.log"] = fmt ? errLog : cleanLog;
      return ["", fmt ? 1 : 0];
    }],
    [/^grep -q .*citation/, ["", 1]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);
  const steps = [];
  const result = await compile(guest, emulator, { format: "/run/rrd-fmt/pre-1", onStep: (e) => steps.push(e) });
  eq("the failing pass is run again without the format", guest.seen.filter((c) => c.includes("pdflatex")).length, 2);
  eq("the format was tried once", withFormat, 1);
  eq("and is reported rejected", result.format, { used: true, rejected: true });
  eq("so the compile is clean", result.log.errors.length, 0);
  check("with an event saying so", steps.some((e) => e.type === "format-rejected"));
}
{
  // The document's own error fails with or without the format: not the format's fault.
  const emulator = fakeEmulator({ "main.tex": new TextEncoder().encode("\\documentclass{article}\n"),
    "main.log": errLog, "main.pdf": new Uint8Array([1]) });
  const guest = scriptedGuest([
    [/pdflatex/, ["", 1]],
    [/^grep -q .*citation/, ["", 1]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);
  const result = await compile(guest, emulator, { format: "/run/rrd-fmt/pre-1" });
  eq("an error that stays without the format does not reject it", result.format, { used: true, rejected: false });
  check("and is still reported", result.log.errors.length > 0);
}
{
  // pdfTeX crashed on a shading its format had lost: exit code 139, a log
  // that only stops, a PDF of 208 bytes. Judged by the log's errors alone the
  // pass was clean, and every later compile did the same.
  const crash = async (crashes) => {
    const emulator = fakeEmulator({ "main.tex": new TextEncoder().encode("\\documentclass{article}\n"),
      "main.log": cleanLog, "main.pdf": new Uint8Array([1]) });
    const guest = scriptedGuest([
      [/pdflatex/, (cmd) => ["", crashes(cmd) ? 139 : 0]],
      [/^grep -q .*citation/, ["", 1]],
      [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
    ], emulator);
    const result = await compile(guest, emulator, { format: "/run/rrd-fmt/pre-1" });
    return { result, runs: guest.seen.filter((cmd) => cmd.includes("pdflatex")).length };
  };
  const lost = await crash((cmd) => cmd.includes("-fmt="));
  eq("a crash with the format is a failed pass: run again without it, and the format rejected",
     [lost.runs, lost.result.format, lost.result.log.errors.length, !!lost.result.pdf], [2, { used: true, rejected: true }, 0, true]);
  const own = await crash(() => true);
  eq("a crash without one too is an error, not the format's",
     [own.result.format, own.result.log.errors.map((e) => e.message)], [{ used: true, rejected: false }, ["pdflatex crashed (exit code 139)"]]);
  eq("and what it left of a PDF is not the compile's", own.result.pdf, null);
}
{
  const emulator = fakeEmulator({ "main.tex": new TextEncoder().encode("\\documentclass{article}\n"),
    "main.log": cleanLog, "main.pdf": new Uint8Array([1]) });
  const guest = scriptedGuest([
    [/pdflatex/, ["", 0]], [/^grep -q .*citation/, ["", 1]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);
  const result = await compile(guest, emulator, {});
  check("without one, no pass names a format", !guest.seen.some((c) => c.includes("-fmt=")));
  eq("and none is reported", result.format, { used: false, rejected: false });
}

console.log("\na biblatex style is installed before the first pass");
{
  // style=apa is apa.bbx and apa.cbx, biblatex-apa's: the Inria poster stopped
  // on "Style 'apa' not found" with the package installable all along.
  const emulator = fakeEmulator({
    "main.tex": new TextEncoder().encode("\\documentclass{article}\n\\usepackage[backend=biber, style=apa]{biblatex}\n"),
    "main.log": cleanLog,
    "main.pdf": new Uint8Array([1])
  });
  const guest = scriptedGuest([
    [/pdflatex/, ["", 0]],
    [/^grep -q .*citation/, ["", 1]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);
  const calls = [];
  const result = await compile(guest, emulator, {
    autoInstall: {
      map: parseOwnerMap("apa.bbx biblatex-apa\napa.cbx biblatex-apa\n"),
      install: async (names) => { calls.push(names); return { added: names }; }
    }
  });
  eq("the style's package came before the first pass", calls, [["biblatex-apa"]]);
  eq("for the style's files", result.installs[0].reasons, { "biblatex-apa": ["apa.bbx", "apa.cbx"] });
}

console.log("\nimports anywhere in the project are installed before the first pass");
{
  // A chapter's import used to surface only when a pass died on it -- one per
  // failed pass, since nonstop TeX stops at the first missing file.
  const emulator = fakeEmulator({
    "main.tex": new TextEncoder().encode("\\documentclass{article}\n\\input{chapters/one}\n"),
    "chapters/one.tex": new TextEncoder().encode("\\usepackage{tikz-cd}\n% \\usepackage{commented}\n"),
    "local.sty": new TextEncoder().encode("\\RequirePackage[dvipsnames]{xcolor}\n"),
    "main.log": cleanLog,
    "main.pdf": new Uint8Array([1])
  });
  const guest = scriptedGuest([
    [/pdflatex/, ["", 0]],
    [/^grep -q .*citation/, ["", 1]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);
  const calls = [];
  const result = await compile(guest, emulator, {
    autoInstall: {
      map: parseOwnerMap("tikz-cd.sty tikz-cd\nxcolor.sty xcolor\ncommented.sty commented\n"),
      install: async (names) => { calls.push(names); return { added: names }; }
    }
  });
  eq("the chapter's import and the shipped package's are planned together, before pass 1",
     calls, [["tikz-cd", "xcolor"]]);
  check("a commented-out import is not installed", !calls.flat().includes("commented"));
  eq("so one pass settles it", result.passes.length, 1);
  eq("the scan is one guest command", guest.seen.filter((c) => /-exec grep -hE/.test(c)).length, 1);
}
{
  // A project that ships its own class keeps it: altacv.cls beside the résumé
  // is the document's, and installing the TeX Live one over it was ~90 s.
  const emulator = fakeEmulator({
    "main.tex": new TextEncoder().encode("\\documentclass{altacv}\n\\usepackage{paracol}\n"),
    "altacv.cls": new TextEncoder().encode("\\RequirePackage{paracol}\n"),
    "main.log": cleanLog,
    "main.pdf": new Uint8Array([1])
  });
  const guest = scriptedGuest([
    [/pdflatex/, ["", 0]],
    [/^grep -q .*citation/, ["", 1]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);
  const calls = [];
  await compile(guest, emulator, {
    autoInstall: {
      map: parseOwnerMap("altacv.cls altacv\nparacol.sty paracol\n"),
      install: async (names) => { calls.push(names); return { added: names }; }
    }
  });
  eq("the class the project ships is not installed; what it imports is", calls, [["paracol"]]);
}

console.log("\na file the log reports missing is installed and the pass is run again");
{
  const emulator = fakeEmulator({
    "main.tex": new TextEncoder().encode("\\documentclass{article}\n"),
    "main.log": missingLog
  });
  const guest = scriptedGuest([
    [/pdflatex/, ["", 0]],
    [/^grep -q .*citation/, ["", 1]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);

  const calls = [];
  const steps = [];
  const result = await compile(guest, emulator, {
    autoInstall: {
      map: parseOwnerMap("newpkg.sty texmf-dist-newpkg\n"),
      install: async (names) => {
        calls.push(names);
        emulator.assets["main.log"] = cleanLog;    // the install is what fixes it
        emulator.assets["main.pdf"] = new Uint8Array([1]);
        return { added: ["texmf-dist-newpkg"] };
      }
    },
    onStep: (e) => steps.push(e)
  });

  eq("one pass, run twice", result.passes.length, 1);
  eq("the retry is counted", result.passes[0].attempts, 2);
  eq("pdflatex ran exactly twice", guest.seen.filter((c) => c.includes("pdflatex")).length, 2);
  eq("installed for the file the log named", calls, [["texmf-dist-newpkg"]]);
  eq("the miss and the install are recorded together",
     result.installs[0].reasons, { "texmf-dist-newpkg": ["newpkg.sty"] });
  eq("the clean retry is what converged", result.converged, true);
  const pass = steps.find((e) => e.type === "pass");
  eq("the pass event carries the retry count", pass.attempts, 2);
  check("and the install is visible as its own step",
        steps.some((e) => e.type === "installed" && e.added.length === 1));
}

console.log("\ninstalling nothing is not worth another pass");
{
  const emulator = fakeEmulator({
    "main.tex": new TextEncoder().encode("\\documentclass{article}\n"),
    "main.log": missingLog
  });
  const guest = scriptedGuest([
    [/pdflatex/, ["", 1]],
    [/^grep -q .*citation/, ["", 1]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);

  const result = await compile(guest, emulator, {
    autoInstall: {
      map: parseOwnerMap("newpkg.sty texmf-dist-newpkg\n"),
      install: async () => ({ added: [] })     // already there, or nothing landed
    }
  });

  eq("the pass ran once", guest.seen.filter((c) => c.includes("pdflatex")).length, 1);
  eq("and is not counted as a retry", result.passes[0].attempts, 1);
  eq("the install is still on the record", result.installs[0].added, []);
  eq("the missing file is still an error", result.converged, false);
}

console.log("\nan installer that fails leaves the compile where the log left it");
{
  const emulator = fakeEmulator({
    "main.tex": new TextEncoder().encode("\\documentclass{article}\n"),
    "main.log": missingLog
  });
  const guest = scriptedGuest([
    [/pdflatex/, ["", 1]],
    [/^grep -q .*citation/, ["", 1]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);

  const steps = [];
  const result = await compile(guest, emulator, {
    autoInstall: {
      map: parseOwnerMap("newpkg.sty texmf-dist-newpkg\n"),
      install: async () => { throw new Error("apk refused"); }
    },
    onStep: (e) => steps.push(e)
  });

  eq("no retry happened", result.passes[0].attempts, 1);
  const failure = steps.find((e) => e.type === "install-failed");
  check("the failure is reported as its own step",
        failure && failure.message === "apk refused", JSON.stringify(failure));
  eq("and nothing is claimed installed", result.installs[0].added, []);
  eq("the log's error stands", result.converged, false);
}

console.log("\na missing file the map cannot explain is reported, not guessed");
{
  const emulator = fakeEmulator({
    "main.tex": new TextEncoder().encode("\\documentclass{article}\n"),
    "main.log": missingLog
  });
  const guest = scriptedGuest([
    [/pdflatex/, ["", 1]],
    [/^grep -q .*citation/, ["", 1]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);

  const steps = [];
  const result = await compile(guest, emulator, {
    autoInstall: {
      map: parseOwnerMap("elsewhere.sty texmf-dist-elsewhere\n"),
      install: async () => { throw new Error("should not have been called"); }
    },
    onStep: (e) => steps.push(e)
  });

  const miss = steps.find((e) => e.type === "missing");
  eq("the file is named", miss && miss.files, ["newpkg.sty"]);
  eq("nothing was installed", result.installs, []);
  eq("and the pass stood as it was", result.passes[0].attempts, 1);
}

console.log("\nwithout an installer the old behaviour is untouched");
{
  const emulator = fakeEmulator({
    "main.log": missingLog
  });
  const guest = scriptedGuest([
    [/pdflatex/, ["", 1]],
    [/^grep -q .*citation/, ["", 1]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);

  const result = await compile(guest, emulator, {});
  eq("one pass", result.passes.length, 1);
  eq("run exactly once", result.passes[0].attempts, 1);
  eq("no installs to report", result.installs, []);
  eq("the file is still listed missing", result.log.missingFiles, ["newpkg.sty"]);
}

// ------------------------------------------------- tools between the passes

/**
 * toolState()'s script, played. It is run as `sh <script> <project> <job>
 * <ext>...`, its answer written into the share. `files(call, exts)` -- or a
 * fixed object -- is which of the job's files exist at the n-th time the
 * script runs, ext -> digest; `glossaries` are the .aux's [writes, reads]
 * pairs. The script digests what it is asked for and every glossary file.
 */
function stateReply(emulator, files, glossaries = []) {
  let call = 0;
  return (bare) => {
    const argv = words(bare);
    const at = argv.indexOf(">");
    const exts = argv.slice(4, at);
    const have = typeof files === "function" ? files(call++, exts, argv) : files;
    const asked = [...new Set([...exts, ...glossaries.flat()])];
    const lines = [
      ...glossaries.map(([writes, reads]) => `glossary:${writes}:${reads}`),
      ...asked.filter((ext) => have[ext]).map((ext) => `md5:${ext}:${have[ext]}`)
    ];
    emulator.files.set(argv[at + 1].slice("/mnt/".length), new TextEncoder().encode(lines.join("\n")));
    return ["", 0];
  };
}

/**
 * Commands that ran the tool-state script, in order (its first argument is
 * the project). bibliographyAuxes() also rides the share but asks for no
 * extension, so it is not one of these.
 */
const stateCalls = (guest) => guest.seen.filter((c) => {
  const argv = words(c);
  return /^sh '\/mnt\/script-[^']*' '\/disk\/project'/.test(c) && argv.indexOf(">") > 4;
});

/**
 * A guest for the between-passes tools: `files` as stateReply() takes them,
 * and whether the machine has biber. The pass, bibtex and tool commands are
 * recorded. The log is clean from the first pass on, so any pass after the
 * first is one the tools asked for -- unless `log` says otherwise.
 * `citations`: the .aux records some, so bibtex runs; `auxBefore`: the
 * digest of the .aux the previous compile left, as prepare() reads it.
 * `bibAuxes`: what bibliographyAuxes()'s script answers -- the .aux files
 * with their own \bibdata and any .bbl already beside them -- when it is not
 * this fake's default (no line, which falls back to the job's .aux alone).
 */
function toolGuest(files = {}, {
  log = cleanLog, sig = null, biber = false, glossaries = [], citations = false, auxBefore = null,
  absent = [], programs = "", bibAuxes = null, readBackBefore = {}
} = {}) {
  const emulator = fakeEmulator({ "main.log": log, "main.pdf": new TextEncoder().encode("%PDF-1.5\n") });
  const prepared = [sig ? `sig:${sig.before}` : "", auxBefore ? `aux:${auxBefore}  -` : "",
    ...Object.entries(readBackBefore).map(([ext, digest]) => `rb:${ext}:${digest.slice(0, 12)}`)]
    .filter(Boolean).join("\n");
  // A tool the machine lacks exits 127, as the shell does; biber, unless `biber`.
  const missingTools = [...absent, ...(biber ? [] : ["biber"])];
  const guest = scriptedGuest([
    [/pdflatex/, ["", 0]],
    [/^grep -q .*citation/, ["", citations ? 0 : 1]],
    [/^sh '\/mnt\/script-[^']*' '\/disk\/project' '[^']*' > /, (bare) => {
      const argv = words(bare);
      const text = typeof bibAuxes === "function" ? bibAuxes(bare)
                 : bibAuxes !== null ? bibAuxes
                 : citations ? "cite:main\nbib:main\n" : "";
      emulator.files.set(argv[argv.indexOf(">") + 1].slice("/mnt/".length), new TextEncoder().encode(text));
      return ["", 0];
    }],
    // shellPrograms(): what the machine has of a tool that exited 127.
    [/^sh '\/mnt\/script-[^']*' '\/disk' /, (bare) => {
      const argv = words(bare);
      emulator.files.set(argv[argv.indexOf(">") + 1].slice("/mnt/".length), new TextEncoder().encode(programs));
      return ["", 0];
    }],
    [/^sh '\/mnt\/script-/, stateReply(emulator, files, glossaries)],
    ...missingTools.map((tool) => [new RegExp(`&& ${tool} `), ["", 127]]),
    [/for e in bcf idx glo acn nlo; do rm -f/, [prepared, 0]],
    [/^echo "sig:/, sig ? [`sig:${sig.after}`, 0] : ["", 0]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);
  return { emulator, guest };
}

const d = (c) => String(c).repeat(32).slice(0, 32);

console.log("\nan index: makeindex after pass 1, and the pass it owes");
{
  const { emulator, guest } = toolGuest({ idx: d("a") });
  const steps = [];
  const result = await compile(guest, emulator, { onStep: (e) => steps.push(e) });
  check("makeindex ran on the job's .idx inside the chroot",
        guest.seen.some((c) => c.startsWith("chroot") && c.includes("makeindex '\\''main.idx'\\''")),
        guest.seen.filter((c) => c.includes("makeindex")).join(" | "));
  // A clean log asks for no rerun, but the .ind only reaches the PDF on the
  // next pass: the old loop stopped after pass 1 and printed no index.
  eq("a second pass ran even though the log was settled", result.passes.length, 2);
  eq("the tool is reported", result.tools.map((t) => [t.tool, t.ran]), [["makeindex", true]]);
  check("as a step", steps.some((e) => e.type === "tool" && e.tool === "makeindex"));
  const first = guest.seen.findIndex((c) => /^sh '\/mnt\/script-/.test(c));
  check("the tools' files were asked about after pass 1, once for every input and output",
        first > guest.seen.findIndex((c) => c.includes("pdflatex")) &&
        words(guest.seen[first]).slice(4, 14).join(" ") === "bcf idx glo acn nlo bbl ind gls acr nls",
        guest.seen[first]);
  check("biber is not asked after when there is no .bcf", !guest.seen.some((c) => /command -v/.test(c)));
}

console.log("\nan index whose input moves after a later pass is sorted again");
{
  // What pass 1 wrote, what makeindex left, what pass 2 rewrote (page
  // numbers shifted), what the rerun left (a new .ind), and then stable.
  const states = [{ idx: d("a") }, { idx: d("a"), ind: d(1) }, { idx: d("b"), ind: d(1) }, { idx: d("b"), ind: d(2) }];
  const { emulator, guest } = toolGuest((call) => states[Math.min(call, states.length - 1)]);
  const steps = [];
  const result = await compile(guest, emulator, { onStep: (e) => steps.push(e) });
  eq("makeindex ran after pass 1 and again after pass 2",
     result.tools.map((t) => t.tool), ["makeindex", "makeindex"]);
  check("the rerun is announced with the input that moved",
        steps.some((e) => e.type === "tool-rerun" && e.pass === 2 && e.inputs.join() === "idx"));
  eq("and owes one more pass, after which the input is stable", result.passes.length, 3);
}
{
  // Same bytes every pass: no rerun, the chain ends where it did before.
  const { emulator, guest } = toolGuest({ idx: d("a") });
  const steps = [];
  const result = await compile(guest, emulator, { onStep: (e) => steps.push(e) });
  eq("an unchanged (or unreported) input is not sorted twice", result.tools.length, 1);
  check("no rerun is announced", !steps.some((e) => e.type === "tool-rerun"));
}
{
  // An input that changes every pass cannot hold the chain past its ceiling.
  const { emulator, guest } = toolGuest((call) => ({ idx: d(call % 10), ind: d(String.fromCharCode(97 + (call % 6))) }));
  const result = await compile(guest, emulator, { maxPasses: 4 });
  eq("a restless input stops at the pass ceiling", result.passes.length, 4);
}

console.log("\na tool that rewrites the output pass 1 already read owes no pass");
{
  // before: the files as pass 1 left them; after: as the tools left them.
  const twoStates = (before, after) => (call) => (call === 0 ? before : after);
  {
    const { emulator, guest } = toolGuest(twoStates({ idx: d("a"), ind: d(1) }, { idx: d("a"), ind: d(1) }));
    const steps = [];
    const result = await compile(guest, emulator, { onStep: (e) => steps.push(e) });
    eq("an unchanged .ind ends the compile after pass 1", result.passes.length, 1);
    eq("makeindex still ran", result.tools.map((t) => [t.tool, t.ran]), [["makeindex", true]]);
    check("and a step says why no pass followed",
          steps.some((e) => e.type === "tool-unchanged" && e.tools.join() === "makeindex" && e.outputs.join() === "ind"));
    const makeindex = guest.seen.findIndex((c) => c.includes("makeindex"));
    const calls = guest.seen.map((c, i) => [c, i]).filter(([c]) => {
      const argv = words(c);
      return /^sh '\/mnt\/script-/.test(c) && argv.indexOf(">") > 4;
    }).map(([, i]) => i);
    check("the digests travel through the share, before makeindex and after it",
          calls.length === 2 && calls[0] < makeindex && calls[1] > makeindex && !guest.seen[makeindex].includes("md5sum"),
          JSON.stringify({ calls, makeindex }));
    eq("the one after asks for what makeindex read and wrote", words(guest.seen[calls[1]]).slice(4, -4), ["idx", "ind"]);
    check("and every console line stayed short", guest.seen.every((c) => c.length < 300));
  }
  {
    const { emulator, guest } = toolGuest(twoStates({ idx: d("a"), ind: d(1) }, { idx: d("a"), ind: d(2) }));
    const steps = [];
    const result = await compile(guest, emulator, { onStep: (e) => steps.push(e) });
    eq("a .ind that moved owes the pass", result.passes.length, 2);
    check("and nothing claims it was unchanged", !steps.some((e) => e.type === "tool-unchanged"));
  }
  {
    // The first compile: no .ind yet, so whatever makeindex writes is new.
    const { emulator, guest } = toolGuest(twoStates({ idx: d("a") }, { idx: d("a"), ind: d(1) }));
    const result = await compile(guest, emulator, {});
    eq("a .ind the previous compile did not leave owes the pass", result.passes.length, 2);
  }
  {
    // A tool that writes nothing leaves nothing to compare, which counts as moved.
    const { emulator, guest } = toolGuest(twoStates({ idx: d("a"), ind: d(1) }, { idx: d("a") }));
    const result = await compile(guest, emulator, {});
    eq("an output with no digest afterwards owes the pass", result.passes.length, 2);
  }
  {
    // Two outputs, one of them moved: the pass is owed.
    const { emulator, guest } = toolGuest(twoStates(
      { glo: d("a"), acn: d("b"), gls: d(1), acr: d(2) }, { glo: d("a"), acn: d("b"), gls: d(1), acr: d(3) }));
    const result = await compile(guest, emulator, {});
    eq("makeglossaries owes the pass when the .acr moved, though the .gls did not", result.passes.length, 2);
    check("and its files were digested after it", words(stateCalls(guest)[1]).slice(4, -4).join(" ") === "glo acn gls acr",
          stateCalls(guest)[1]);
  }
  {
    const still = { glo: d("a"), nlo: d("b"), gls: d(1), nls: d(2) };
    const { emulator, guest } = toolGuest(twoStates(still, still));
    const result = await compile(guest, emulator, {});
    eq("glossaries and a nomenclature that both stand still owe nothing", result.passes.length, 1);
    eq("both tools ran", result.tools.map((t) => t.tool), ["makeglossaries", "nomencl"]);
  }
  {
    // A job name with a space reaches the script as one word.
    const { emulator, guest } = toolGuest(twoStates({ idx: d("a"), ind: d(1) }, { idx: d("a"), ind: d(1) }));
    emulator.assets["my paper.log"] = cleanLog;
    const result = await compile(guest, emulator, { job: "my paper" });
    eq("a job name with a space is one argument to the script", words(stateCalls(guest)[0])[3], "my paper");
    eq("and its unchanged .ind owes nothing", result.passes.length, 1);
  }
  {
    // The index input moves on pass 2 (page numbers shifted) and makeindex
    // sorts it again -- into the .ind it wrote after pass 1. The page already
    // carries that .ind, so the rerun owes nothing; before, it cost pass 3.
    const states = [{ idx: d("a") }, { idx: d("a"), ind: d(1) }, { idx: d("b"), ind: d(1) }, { idx: d("b"), ind: d(1) }];
    const { emulator, guest } = toolGuest((call) => states[Math.min(call, states.length - 1)]);
    const steps = [];
    const result = await compile(guest, emulator, { onStep: (e) => steps.push(e) });
    eq("makeindex ran after pass 1 and again after pass 2", result.tools.map((t) => t.tool), ["makeindex", "makeindex"]);
    check("the rerun was announced", steps.some((e) => e.type === "tool-rerun" && e.pass === 2));
    eq("and its unchanged .ind ended the compile there", result.passes.length, 2);
  }
  {
    // What the console used to drop: a tool that prints more than the tail
    // holds after the digests it took first. Through the share, the answer
    // does not share the console with the tool.
    const { emulator, guest } = toolGuest(twoStates({ idx: d("a"), ind: d(1) }, { idx: d("a"), ind: d(1) }));
    const chatty = scriptedGuest([[/makeindex/, ["x".repeat(2000), 0]]], emulator);
    // The runner hands back the console tail, as the real one does.
    const capped = async (command, options) =>
      String(await (/makeindex/.test(command) ? chatty : guest)(command, options)).slice(-400);
    const result = await compile(capped, emulator, {});
    eq("a tool's long output does not cost the pass its digests saved", result.passes.length, 1);
  }
}

console.log("\nthe glossaries a document declares, not only the main one");
{
  // \usepackage[symbols]{glossaries}: the .aux names a third glossary, whose
  // .sls moved while the .gls did not. Only .gls and .acr were compared, so
  // the compile stopped after pass 1 with the previous symbol list.
  const glossaries = [["gls", "glo"], ["acr", "acn"], ["sls", "slo"]];
  const { emulator, guest } = toolGuest(
    (call) => (call === 0 ? { glo: d("a"), slo: d("b"), gls: d(1), sls: d(1) } : { glo: d("a"), slo: d("b"), gls: d(1), sls: d(2) }),
    { glossaries });
  const result = await compile(guest, emulator, {});
  eq("a symbols list that moved owes the pass", result.passes.length, 2);
  eq("makeglossaries ran once for all of them", result.tools.map((t) => t.tool), ["makeglossaries"]);
}
{
  // A document whose only glossary is its own \newglossary: no .glo, no .acn.
  const glossaries = [["not", "ntn"]];
  const { emulator, guest } = toolGuest(
    (call) => (call === 0 ? { ntn: d("a") } : { ntn: d("a"), not: d(1) }), { glossaries });
  const result = await compile(guest, emulator, {});
  eq("makeglossaries runs for a glossary of the document's own", result.tools.map((t) => t.tool), ["makeglossaries"]);
  eq("and its new output owes the pass", result.passes.length, 2);
}

console.log("\nno tool inputs: the chain is as it was");
{
  const { emulator, guest } = toolGuest({});
  const result = await compile(guest, emulator, {});
  eq("one pass for a clean document", result.passes.length, 1);
  eq("no tools", result.tools, []);
  check("the old inputs were cleared before pass 1, so a stale .idx cannot ask",
        guest.seen.findIndex((c) => /do rm -f/.test(c)) < guest.seen.findIndex((c) => c.includes("pdflatex")));
  eq("one question about the tools' files, and no digest after them", stateCalls(guest).length, 1);
}

console.log("\nglossaries and a nomenclature");
{
  const { emulator, guest } = toolGuest({ glo: d("a"), nlo: d("b") });
  const result = await compile(guest, emulator, {});
  eq("both tools ran, in order", result.tools.map((t) => t.tool), ["makeglossaries", "nomencl"]);
  check("makeglossaries is given the job name",
        guest.seen.some((c) => c.includes("makeglossaries '\\''main'\\''")));
  check("nomencl runs makeindex with its style and output",
        guest.seen.some((c) => c.includes("-s nomencl.ist -o '\\''main.nls'\\''")));
  eq("and the owed pass ran", result.passes.length, 2);
}

console.log("\nbiblatex with biber");
{
  const { emulator, guest } = toolGuest({ bcf: d("a") }, { biber: true });
  const result = await compile(guest, emulator, {});
  eq("biber runs where the machine has it", result.tools.map((t) => [t.tool, t.ran]), [["biber", true]]);
  check("on the job", guest.seen.some((c) => c.includes("biber '\\''main'\\''")));
  check("and bibtex does not, since the aux has no \\citation", !guest.seen.some((c) => /&& bibtex/.test(c)));
}
{
  // The image has no biber. The citations can then never resolve, and the
  // old loop ran all four passes waiting for them.
  const citationOnly = new TextEncoder().encode(
    "This is pdfTeX, Version 3.141592653-2.6-1.55.0 (TeX Live 2024)\n" +
    "LaTeX Warning: Citation `knuth1984' on page 1 undefined on input line 5.\n" +
    "Output written on main.pdf (1 page, 9123 bytes).\n"
  );
  const { emulator, guest } = toolGuest({ bcf: d("a") }, { log: citationOnly, programs: "biber\t\t\t\t\n" });
  const steps = [];
  const result = await compile(guest, emulator, { onStep: (e) => steps.push(e) });
  const reported = steps.find((e) => e.type === "tool-missing");
  eq("a missing biber is reported as such, with what the machine has of it",
     reported && [reported.tool, reported.program, reported.found && reported.found.path], ["biber", "biber", null]);
  eq("and recorded as not run", result.tools.map((t) => [t.tool, t.ran, t.missing, t.code]), [["biber", false, true, 127]]);
  eq("no passes are spent waiting for citations that cannot come", result.passes.length, 1);
  eq("the document is not called converged", result.converged, false);
  eq("found missing by running it once, not by asking first", guest.seen.filter((c) => /biber '/.test(c)).length, 1);
  check("and nothing asks the old way", !guest.seen.some((c) => /command -v \$b/.test(c)));
}
{
  // The image still has no biber, but the page can run BusyTeX's in a worker
  // and write the .bbl back, so the machine's next pass has a bibliography.
  // The .bib keeps its directory: \addbibresource names the path biber
  // resolves from the project root.
  const bcf = new TextEncoder().encode("<?xml version=\"1.0\"?><bcf:controlfile/>");
  const bib = new TextEncoder().encode("@book{knuth, title={The TeXbook}}");
  const { emulator, guest } = toolGuest(
    (call) => (call === 0 ? { bcf: d("a") } : { bcf: d("a"), bbl: d("b") }),
    { log: cleanLog }
  );
  emulator.assets["main.bcf"] = bcf;
  emulator.assets["bib-database/references.bib"] = bib;
  const calls = [];
  const biber = {
    run: async (request) => {
      calls.push({
        job: request.job,
        bcf: new TextDecoder().decode(request.bcf),
        files: request.files.map((file) => [file.path, new TextDecoder().decode(file.contents)])
      });
      return { bbl: new TextEncoder().encode("\\entry{knuth}\n"), output: "$ biber\n" };
    }
  };
  const steps = [];
  const result = await compile(guest, emulator, { biber, onStep: (e) => steps.push(e) });
  eq("the machine's biber is tried first", guest.seen.filter((c) => /biber '/.test(c)).length, 1);
  eq("then the browser's runs once", calls.length, 1);
  eq("on this job", calls[0] && calls[0].job, "main");
  eq("with the .bcf pass 1 wrote", calls[0] && calls[0].bcf, new TextDecoder().decode(bcf));
  eq("and the .bib under its own path",
     calls[0] && calls[0].files, [["bib-database/references.bib", new TextDecoder().decode(bib)]]);
  eq("the .bbl is on the disk for the next pass",
     new TextDecoder().decode(emulator.assets["main.bbl"]), "\\entry{knuth}\n");
  eq("the next pass typeset it", result.passes.length, 2);
  eq("the report shows biber ran in the browser",
     result.tools.map((t) => [t.tool, t.ran, !!t.browser]), [["biber", true, true]]);
  eq("no missing-tool question was asked", steps.filter((e) => e.type === "tool-missing"), []);
  check("the browser run was announced", steps.some((e) => e.type === "biber-browser" && e.job === "main"));
}
{
  // A browser biber that cannot load leaves the old answer: the tool is
  // missing, the citations are final, and the machine is asked why.
  const { emulator, guest } = toolGuest({ bcf: d("a") }, {
    log: cleanLog, programs: "biber\t\t\t\t\n"
  });
  emulator.assets["main.bcf"] = new TextEncoder().encode("bcf");
  const steps = [];
  const result = await compile(guest, emulator, {
    biber: { run: async () => { throw new Error("biber.wasm answered HTTP 404"); } },
    onStep: (e) => steps.push(e)
  });
  eq("the guest's missing biber stays in the report",
     result.tools.map((t) => [t.tool, t.ran, t.missing]), [["biber", false, true]]);
  check("the browser failure is announced",
        steps.some((e) => e.type === "biber-browser-failed" && /404/.test(e.message)));
  eq("and the missing-tool question still names it",
     steps.find((e) => e.type === "tool-missing")?.tool, "biber");
  eq("no pass is spent on citations that cannot come", result.passes.length, 1);
}
{
  // A machine that has biber (the test guest) never asks the browser.
  const { emulator, guest } = toolGuest({ bcf: d("a"), bbl: d("b") }, { biber: true, log: cleanLog });
  let called = false;
  const result = await compile(guest, emulator, {
    biber: { run: async () => { called = true; throw new Error("the browser should not run"); } }
  });
  eq("the machine's own biber is used",
     result.tools.map((t) => [t.tool, t.ran, !!t.browser]), [["biber", true, false]]);
  check("and the browser was not asked", !called);
}
{
  // Any tool, the same way: the image has no makeglossaries command, though
  // TeX Live's script may be on the disk. What it would have written owes no
  // pass, and the machine is asked why it is missing only once a tool is.
  const { emulator, guest } = toolGuest({ glo: d("a") }, {
    biber: true, absent: ["makeglossaries"],
    programs: "makeglossaries\t\t/usr/share/texmf-dist/scripts/glossaries/makeglossaries\tperl\t1\n"
  });
  const steps = [];
  const result = await compile(guest, emulator, { onStep: (e) => steps.push(e) });
  const reported = steps.find((e) => e.type === "tool-missing");
  eq("makeglossaries is named missing, with its script on the disk",
     reported && [reported.tool, reported.found && reported.found.script], ["makeglossaries", "/usr/share/texmf-dist/scripts/glossaries/makeglossaries"]);
  eq("its outputs owe no pass", result.passes.length, 1);
  const present = toolGuest({ idx: d("a") }, { biber: true });
  await compile(present.guest, present.emulator, {});
  check("a tool that is there costs no question about it",
        !present.guest.seen.some((c) => /^sh '\/mnt\/script-[^']*' '\/disk' /.test(c)));
}

console.log("\na Stop ends the compile, including from inside a dependency");
{
  const token = { requested: false };
  const emulator = fakeEmulator({
    "main.tex": new TextEncoder().encode(
      "\\makeatletter\n\\newcommand{\\Sref}[1]{\\@ifundefined{xr@S@#1}{}{}}\n\\makeatother\n" +
      "\\InputIfFileExists{xref-supplement.tex}{}{}\n"),
    "supplement.tex": new TextEncoder().encode("\\documentclass{article}\n"),
    "main.log": cleanLog, "supplement.log": cleanLog
  });
  const guest = scriptedGuest([
    // The user presses Stop while the dependency's first pass runs.
    [/pdflatex/, () => { token.requested = true; return ["", 0]; }],
    [/-newer/, ["", 1]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);
  const steps = [];
  let error = null;
  try {
    await compile(cancellable(guest, token), emulator, { onStep: (e) => steps.push(e) });
  } catch (err) { error = err; }
  check("the compile ends as cancelled", error && error.cancelled === true, error && error.message);
  check("not as a dependency that failed to build", !steps.some((e) => e.type === "xref-failed"));
  eq("and main.tex's passes never ran",
     guest.seen.filter((c) => c.includes("pdflatex") && c.includes("'\\''main.tex'\\''")).length, 0);
}

console.log("\na PDF this compile did not write is not this compile's");
{
  // A fatal error writes no PDF and leaves the last one in place: same size,
  // same nanosecond mtime before and after.
  const sig = "9 2026-10-18 16:30:00.178856890 +0000";
  const { emulator, guest } = toolGuest({}, { sig: { before: sig, after: sig } });
  const steps = [];
  const result = await compile(guest, emulator, { onStep: (e) => steps.push(e) });
  eq("the stale PDF is not returned", result.pdf, null);
  eq("the result says why", result.stale, true);
  check("and a step says which file", steps.some((e) => e.type === "stale" && e.file === "main.pdf"));
  eq("its synctex is not read either", result.synctex, null);
  check("the PDF was never read out", !guest.tarred.includes("main.pdf") &&
        !guest.seen.some((c) => /^cp '\/disk\/project\/main\.pdf'/.test(c)), JSON.stringify(guest.tarred));
}
{
  const { emulator, guest } = toolGuest({}, {
    sig: { before: "9 2026-10-18 16:30:00.1 +0000", after: "9 2026-10-18 16:30:04.7 +0000" }
  });
  const result = await compile(guest, emulator, {});
  check("a PDF rewritten at the same size is fresh", result.pdf && !result.stale);
}
{
  // No PDF before: whatever exists after is this compile's.
  const { emulator, guest } = toolGuest({}, { sig: { before: "", after: "9 2026-10-18 16:30:04.7 +0000" } });
  const result = await compile(guest, emulator, {});
  check("a first PDF is fresh", result.pdf && !result.stale);
}

// ------------------------------------------------------- bibtex's own output

console.log("\nbibtex's .bbl is judged like any tool's output");
{
  // The previous compile left its .aux and .bbl, so pass 1 is clean; then an
  // author's name was fixed in the .bib. bibtex rewrote the .bbl after pass 1,
  // and the old chain stopped there: the PDF kept the previous bibliography.
  const { emulator, guest } = toolGuest((call) => ({ bbl: call === 0 ? d(1) : d(2) }), { citations: true });
  const result = await compile(guest, emulator, {});
  eq("a .bbl that moved owes the pass", result.passes.length, 2);
  eq("bibtex ran once", guest.seen.filter((c) => /&& bibtex/.test(c)).length, 1);
  eq("and is reported as it always was", result.bibtex && result.bibtex.ran, true);
  eq("not as one of the other tools", result.tools, []);
  const state = new Set(stateCalls(guest));
  const calls = guest.seen.map((c, i) => [c, i]).filter(([c]) => state.has(c)).map(([, i]) => i);
  const bib = guest.seen.findIndex((c) => /&& bibtex/.test(c));
  check("the .bbl is digested before bibtex and after it",
        calls.length === 2 && calls[0] < bib && calls[1] > bib, JSON.stringify({ calls, bib }));
  eq("the question after asks for the .bbl alone", words(guest.seen[calls[1]]).slice(4, -4), ["bbl"]);
}
{
  const { emulator, guest } = toolGuest({ bbl: d(1) }, { citations: true });
  const steps = [];
  const result = await compile(guest, emulator, { onStep: (e) => steps.push(e) });
  eq("a .bbl bibtex wrote again byte for byte owes nothing", result.passes.length, 1);
  check("and a step names bibtex as the tool",
        steps.some((e) => e.type === "tool-unchanged" && e.tools.join() === "bibtex" && e.outputs.join() === "bbl"));
}
{
  const { emulator, guest } = toolGuest((call) => (call === 0 ? {} : { bbl: d(1) }), { citations: true });
  const result = await compile(guest, emulator, {});
  eq("a first .bbl owes the pass", result.passes.length, 2);
}

console.log("\nmultibib's secondary .aux files each get their own bibtex");
{
  // The main .aux names neither Math nor Phys; multibib writes them beside
  // it, each with its own \bibdata. Running only the job's .aux left their
  // citations undefined forever, however many passes ran.
  const before = { main: d("a"), Math: d("b"), Phys: d("c") };
  const after = { main: d("1"), Math: d("2"), Phys: d("3") };
  const files = (call, exts, argv) => ({ bbl: (call === 0 ? before : after)[argv[3]] });
  const { emulator, guest } = toolGuest(files, {
    citations: true,
    bibAuxes: `cite:main\nbib:main\nbib:Math\nbbl:Math:${before.Math}\nbib:Phys\nbbl:Phys:${before.Phys}`
  });
  const steps = [];
  const result = await compile(guest, emulator, { onStep: (e) => steps.push(e) });
  eq("bibtex ran for each .aux", guest.seen.filter((c) => /&& bibtex/.test(c)).length, 3);
  eq("in the order they were found", result.bibtex.runs.map((run) => run.name), ["main", "Math", "Phys"]);
  eq("a step names each run", steps.filter((e) => e.type === "bibtex").map((e) => e.name),
     ["main", "Math", "Phys"]);
  eq("each secondary .bbl that moved owes the pass", result.passes.length, 2);
  check("a secondary .bbl is digested under its own name",
        stateCalls(guest).some((c) => words(c)[3] === "Math" && words(c).includes("bbl")));
  eq("and the result keeps the aggregate shape the page reads",
     [result.bibtex.ran, result.bibtex.code, result.bibtex.runs.length], [true, 0, 3]);
}
{
  // \citeMath only: the main .aux records nothing, so the old gate -- the
  // job's .aux and the ones it \@inputs -- said there was no bibliography.
  const { emulator, guest } = toolGuest({}, {
    citations: true,
    bibAuxes: "cite:Math\nbib:Math\n"
  });
  const result = await compile(guest, emulator, {});
  eq("a citation only in a secondary .aux still runs bibtex",
     result.bibtex && result.bibtex.runs.map((run) => run.name), ["Math"]);
}
{
  // All three .bbl files byte for byte what pass 1 read: bibtex ran, and
  // nothing about the page changed.
  const still = { main: d("a"), Math: d("b"), Phys: d("c") };
  const files = (call, exts, argv) => ({ bbl: still[argv[3]] });
  const { emulator, guest } = toolGuest(files, {
    citations: true,
    bibAuxes: `cite:main\nbib:main\nbib:Math\nbbl:Math:${still.Math}\nbib:Phys\nbbl:Phys:${still.Phys}`
  });
  const steps = [];
  const result = await compile(guest, emulator, { onStep: (e) => steps.push(e) });
  eq("bibtex still ran for each", result.bibtex.runs.length, 3);
  eq("but no pass is owed", result.passes.length, 1);
  check("and the unchanged step names every output",
        steps.some((e) => e.type === "tool-unchanged" && e.tools.join() === "bibtex" &&
                          e.outputs.join() === "bbl,bbl:Math,bbl:Phys"));
}

/** A POSIX shell with grep, sed and md5sum, to run the chain's own command lines; null for none. */
function findShell() {
  for (const shell of [process.env.RRD_SH, "sh", "bash", "dash"].filter(Boolean)) {
    const probe = spawnSync(shell, ["-c", "command -v grep && command -v sed && command -v md5sum && command -v awk && echo ok"], { encoding: "utf8" });
    if (!probe.error && /ok\s*$/.test(String(probe.stdout))) return shell;
  }
  return null;
}
const shell = findShell();

/**
 * Run a command the chain sent, in a scratch directory standing for the
 * project. On stdin, not as `-c`'s argument: an MSYS shell spawned from
 * Windows re-parses its command line and halves the backslashes the
 * command's own quoting carries, which the guest's shell never sees.
 */
function inProject(files, command) {
  const dir = mkdtempSync(join(tmpdir(), "rrd-compile-"));
  try {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    // Relative to the scratch directory, so a temp path with spaces cannot
    // split where the guest's /disk/project never would.
    return spawnSync(shell, [], { cwd: dir, encoding: "utf8", input: command.replaceAll("/disk/project", ".") + "\n" });
  } finally {
    // WSL's bash.exe -- the only bash on a PowerShell PATH -- holds its
    // working directory for a moment after it exits (EBUSY). A scratch
    // directory left behind is not a failure of the chain.
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* left in tmp */ }
  }
}

console.log("\nthe bibliography scan finds every .aux bibtex must read");
{
  // \include writes a chapter's \citation lines into its own .aux and leaves
  // \@input{chap1.aux} in the main one; multibib writes its secondary auxes
  // beside the job and names them nowhere. Asked of the main .aux alone, a
  // thesis cited nothing, never got bibtex, and ran every pass to the ceiling.
  if (!shell) {
    console.log("  SKIP  no POSIX shell with grep, sed, md5sum and awk here to run it on");
  } else {
    const scan = (files) => {
      const result = inProject({ ...files, "scan.sh": BIB_AUXES }, "sh scan.sh . main");
      return String(result.stdout).split(/\r?\n/).filter(Boolean).sort();
    };
    eq("a citation and its .bibdata in the main .aux",
       scan({ "main.aux": "\\relax\n\\citation{knuth84}\n\\bibdata{refs}\n" }), ["bib:main", "cite:main"]);
    eq("a citation only in a chapter's .aux, as \\include leaves it",
       scan({ "main.aux": "\\relax\n\\@input{chap1.aux}\n\\bibdata{refs}\n",
              "chap1.aux": "\\relax\n\\citation{knuth84}\n" }), ["bib:main", "cite:chap1"]);
    eq("chapters that cite nothing are no citation",
       scan({ "main.aux": "\\relax\n\\@input{chap1.aux}\n", "chap1.aux": "\\relax\n" }), []);
    eq("an input .aux that is not there is left out",
       scan({ "main.aux": "\\relax\n\\@input{chap1.aux}\n" }), []);
    eq("and does not hide a citation elsewhere",
       scan({ "main.aux": "\\relax\n\\citation{knuth84}\n\\@input{chap2.aux}\n" }), ["cite:main"]);
    eq("multibib's own aux, which the main one never names",
       scan({ "main.aux": "\\relax\n", "Math.aux": "\\relax\n\\citation{paper3}\n\\bibdata{refs-etc}\n" }),
       ["bib:Math", "cite:Math"]);
    eq("a name with a space stays whole",
       scan({ "main.aux": "\\relax\n", "My Math.aux": "\\relax\n\\bibdata{refs}\n\\citation{a}\n" }),
       ["bib:My Math", "cite:My Math"]);
    eq("another document's .aux, with its .tex or .ltx beside it, is not this compile's",
       scan({ "main.aux": "\\relax\n\\citation{a}\n\\bibdata{refs}\n",
              "supplement.aux": "\\relax\n\\citation{b}\n\\bibdata{other}\n",
              "supplement.tex": "\\documentclass{article}\n",
              "extra.aux": "\\relax\n\\citation{c}\n\\bibdata{more}\n",
              "extra.ltx": "\\documentclass{article}\n" }), ["bib:main", "cite:main"]);
    const hash = createHash("md5").update("previous bbl\n").digest("hex");
    const withBbl = scan({ "main.aux": "\\relax\n",
                           "Math.aux": "\\relax\n\\citation{paper3}\n\\bibdata{refs-etc}\n",
                           "Math.bbl": "previous bbl\n" });
    check("a .bbl already there is digested before bibtex runs",
          withBbl.includes(`bbl:Math:${hash}`), JSON.stringify(withBbl));
  }
}

// ------------------------------------------- what another pass cannot define

const unresolvedLog = new TextEncoder().encode(
  "This is pdfTeX, Version 3.141592653-2.6-1.55.0 (TeX Live 2024)\n" +
  "LaTeX Warning: Reference `sec:todo' on page 1 undefined on input line 7.\n\n" +
  "LaTeX Warning: There were undefined references.\n\n" +
  "Output written on main.pdf (1 page, 9123 bytes).\n"
);

console.log("\na reference no pass can define ends the compile once the .aux stands still");
{
  // Pass 1 wrote back the .aux the previous compile left, so pass 2 would
  // read the same and print the same. The old chain read "There were
  // undefined references" as a rerun request and ran to the ceiling.
  const { emulator, guest } = toolGuest({ aux: d("c") }, { log: unresolvedLog, auxBefore: d("c") });
  const steps = [];
  const result = await compile(guest, emulator, { onStep: (e) => steps.push(e) });
  eq("one pass, where four ran", result.passes.length, 1);
  const step = steps.find((e) => e.type === "unresolved");
  eq("a step names what stays undefined", step && [step.pass, step.references, step.citations], [1, ["sec:todo"], []]);
  eq("the .aux came with the tools' question after pass 1, not one of its own", stateCalls(guest).length, 1);
  check("the tools' question asked for it", words(stateCalls(guest)[0]).includes("aux"), stateCalls(guest)[0]);
  eq("and the compile is not called converged", result.converged, false);
  eq("it stopped on what no pass can resolve", result.stopped, "unresolved");
}
{
  // A first compile has no .aux before it; pass 2 reads pass 1's and writes it back.
  const { emulator, guest } = toolGuest({ aux: d("c") }, { log: unresolvedLog });
  const result = await compile(guest, emulator, {});
  eq("a first compile stops after pass 2", result.passes.length, 2);
  eq("whose question asked for the .aux alone", words(stateCalls(guest)[1]).slice(4, -4), ["aux"]);
}
{
  const { emulator, guest } = toolGuest((call) => ({ aux: d(call) }), { log: unresolvedLog, auxBefore: d("c") });
  const result = await compile(guest, emulator, { maxPasses: 4 });
  eq("an .aux that keeps moving still runs to the ceiling", result.passes.length, 4);
  eq("and says it stopped there", result.stopped, "ceiling");
}
{
  const rerunLog = new TextEncoder().encode(
    "This is pdfTeX, Version 3.141592653-2.6-1.55.0 (TeX Live 2024)\n" +
    "LaTeX Warning: Reference `sec:todo' on page 1 undefined on input line 7.\n\n" +
    "LaTeX Warning: Label(s) may have changed. Rerun to get cross-references right.\n\n"
  );
  const { emulator, guest } = toolGuest({ aux: d("c") }, { log: rerunLog, auxBefore: d("c") });
  const result = await compile(guest, emulator, { maxPasses: 3 });
  eq("a rerun LaTeX asks for is run whatever the digest says", result.passes.length, 3);
}
{
  const { emulator, guest } = toolGuest({}, { log: unresolvedLog });
  const result = await compile(guest, emulator, { maxPasses: 4 });
  eq("a guest that cannot say gets the old behaviour", result.passes.length, 4);
}
{
  // A key the .bib lacks: bibtex's new .bbl still gets its pass, and then
  // the citation that stays undefined ends the compile.
  const citationLog = new TextEncoder().encode(
    "This is pdfTeX, Version 3.141592653-2.6-1.55.0 (TeX Live 2024)\n" +
    "LaTeX Warning: Citation `nokey' on page 1 undefined on input line 5.\n\n" +
    "LaTeX Warning: There were undefined references.\n\n" +
    "Output written on main.pdf (1 page, 9123 bytes).\n"
  );
  const { emulator, guest } = toolGuest((call) => (call === 0 ? { aux: d("c") } : { aux: d("c"), bbl: d(1) }),
                                         { log: citationLog, citations: true, auxBefore: d("c") });
  const steps = [];
  const result = await compile(guest, emulator, { onStep: (e) => steps.push(e) });
  eq("bibtex's pass ran, and no more", result.passes.length, 2);
  const step = steps.find((e) => e.type === "unresolved");
  eq("the key that stays undefined is named", step && step.citations, ["nokey"]);
}
if (shell) {
  // prepare()'s digest, as the guest's shell answers it.
  const { emulator, guest } = toolGuest({});
  await compile(guest, emulator, {});
  const asked = guest.seen.find((c) => /for e in bcf idx glo acn nlo; do rm -f/.test(c));
  const aux = "\\relax\n\\newlabel{sec:a}{{1}{1}}\n";
  const answer = inProject({ "main.aux": aux }, asked);
  eq("the .aux before pass 1 is digested by the guest's shell",
     (answer.stdout.match(/aux:([0-9a-f]{32})/) || [])[1], createHash("md5").update(aux).digest("hex"));
  const none = inProject({}, asked);
  check("and with none, there is no digest and nothing on stderr",
        /aux:\s*$/m.test(none.stdout) && none.stderr === "", JSON.stringify(none));
  const toc = "\\contentsline {section}{\\numberline {1}Intro}{1}{}%\n";
  const withToc = inProject({ "main.aux": aux, "main.toc": toc }, asked);
  eq("a table of contents before pass 1 is digested too, to twelve digits",
     (withToc.stdout.match(/^rb:toc:([0-9a-f]+)$/m) || [])[1], createHash("md5").update(toc).digest("hex").slice(0, 12));
  check("and a list there is not is not mentioned", !/rb:lof/.test(withToc.stdout) && withToc.stderr === "",
        JSON.stringify(withToc));
  eq("the question still ends well with none of them", none.status, 0);
} else {
  console.log("  SKIP  no POSIX shell here to run prepare()'s command on");
}

// ------------------------------------------- what LaTeX does not warn about

console.log("\na table of contents is typeset by the pass after the one that writes it");
{
  // LaTeX prints no warning when the .toc moves: a document's first compile
  // stopped after pass 1 with an empty table of contents, and every later
  // compile printed the one the compile before had written.
  const { emulator, guest } = toolGuest({ aux: d("c"), toc: d("e") });
  const steps = [];
  const result = await compile(guest, emulator, { onStep: (e) => steps.push(e) });
  eq("a first compile runs the pass that typesets its new table of contents", result.passes.length, 2);
  const step = steps.find((e) => e.type === "read-back");
  eq("and says which file asked for it", step && [step.pass, step.files], [1, ["main.toc"]]);
  check("the question after pass 2 asks for the read-back files with the .aux",
        words(stateCalls(guest)[1]).includes("toc") && words(stateCalls(guest)[1]).includes("aux"), stateCalls(guest)[1]);
  eq("and converges", result.converged, true);
}
{
  const { emulator, guest } = toolGuest({ aux: d("c"), toc: d("e") }, { readBackBefore: { toc: d("e") } });
  const result = await compile(guest, emulator, {});
  eq("one the last compile left as it is now owes nothing", result.passes.length, 1);
  eq("and asks nothing after pass 1 beyond the tools' question", stateCalls(guest).length, 1);
}
{
  const { emulator, guest } = toolGuest((call) => ({ aux: d("c"), lof: d(call) }));
  const result = await compile(guest, emulator, { maxPasses: 4 });
  eq("a list of figures that keeps moving runs to the ceiling", result.passes.length, 4);
}
{
  // The 12-digit prefix prepare() reads is what the full digest is compared on.
  const { emulator, guest } = toolGuest({ aux: d("c"), nav: "0123456789abcdef0123456789abcdef" },
    { readBackBefore: { nav: "0123456789abcdef0123456789abcdef" } });
  eq("beamer's navigation is compared on the digest prefix", (await compile(guest, emulator, {})).passes.length, 1);
}
{
  const { emulator, guest } = toolGuest({ aux: d("c") });
  await compile(guest, emulator, { maxPasses: 3 });
  check("a document without any asks for none of them after pass 1",
        stateCalls(guest).length === 1 && words(stateCalls(guest)[0]).includes("toc"), JSON.stringify(stateCalls(guest)));
}

console.log("\nan .aux with pdfTeX's ^^ escapes is decoded before bibtex, and only such a one");
{
  const escaped = new TextEncoder().encode("\\relax\n\\citation{s^^c3^^bcnkel}\n\\bibdata{refs}\n");
  const { emulator, guest } = toolGuest({}, { citations: true, bibAuxes: "cite:main\nbib:main\ncaret:main\n" });
  emulator.assets["main.aux"] = escaped;
  await compile(guest, emulator, {});
  check("the flagged .aux was read", guest.tarred.includes("main.aux"), JSON.stringify(guest.tarred));
  eq("and written back with the key's own bytes", new TextDecoder().decode(emulator.assets["main.aux"]),
     "\\relax\n\\citation{sünkel}\n\\bibdata{refs}\n");
  const bibtex = guest.seen.findIndex((c) => c.includes("&& bibtex"));
  const written = guest.seen.findIndex((c) => /^mkdir -p .* && cp '\/mnt\/[^']*' '\/disk\/project\/main\.aux'/.test(c));
  check("before bibtex ran", written >= 0 && written < bibtex, JSON.stringify({ written, bibtex }));
}
{
  const { emulator, guest } = toolGuest({}, { citations: true });
  emulator.assets["main.aux"] = new TextEncoder().encode("\\relax\n\\citation{knuth84}\n\\bibdata{refs}\n");
  await compile(guest, emulator, {});
  check("an .aux the scan found no escape in is not read at all", !guest.tarred.includes("main.aux"), JSON.stringify(guest.tarred));
}
if (shell) {
  const scan = (files) => String(inProject({ ...files, "scan.sh": BIB_AUXES }, "sh scan.sh . main").stdout)
    .split(/\r?\n/).filter(Boolean).sort();
  eq("the scan flags an .aux holding a high byte as ^^xx",
     scan({ "main.aux": "\\relax\n\\citation{s^^c3^^bcnkel}\n\\bibdata{refs}\n" }), ["bib:main", "caret:main", "cite:main"]);
  eq("and not one whose only ^^ is a control character's",
     scan({ "main.aux": "\\relax\n\\citation{a^^Mb}\n\\citation{x^^3fy}\n\\bibdata{refs}\n" }), ["bib:main", "cite:main"]);
} else {
  console.log("  SKIP  no POSIX shell here to run the bibliography scan on");
}

// ------------------------------------------------ a compile that changes nothing

console.log("\na compile that ended with nothing owed is not run again until something changes");
{
  // A user's ETSII thesis, booted with nothing changed since its last
  // compile, spent a 335 s pass writing the PDF already on the disk.
  const pdf = new TextEncoder().encode("%PDF-1.5 the settled compile's\n");
  const emulator = fakeEmulator({ "main.log": cleanLog, "main.pdf": pdf });
  let fdb = "a".repeat(32);
  const guest = scriptedGuest([
    [/pdflatex/, ["", 0]],
    [/^echo "fdb:/, () => [`fdb:${fdb}  -`, 0]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);
  const digests = () => guest.seen.filter((c) => c.startsWith('echo "fdb:')).length;

  const quick = await compile(guest, emulator, { digestAfterMs: 60000 });
  eq("a compile quicker than the threshold takes no digest", [quick.digest, digests()], [null, 0]);
  const plain = await compile(guest, emulator, {});
  eq("nor one whose caller did not ask", [plain.digest, digests()], [null, 0]);

  const slow = await compile(guest, emulator, { digestAfterMs: 0 });
  eq("one that settled takes it once", [slow.digest, digests()], [fdb, 1]);
  const lastPass = guest.seen.map((c) => c.includes("pdflatex")).lastIndexOf(true);
  check("after its last pass", guest.seen.findIndex((c) => c.startsWith('echo "fdb:')) > lastPass);
  check("and its command stays short on the console", guest.seen.every((c) => c.length < 300));

  const before = guest.seen.length;
  const kept = await upToDate(guest, emulator, { job: "main", digest: slow.digest });
  // The share's own files are removed by `rm` where the emulator cannot
  // drop them (files.js dropShare()); a browser's makes no such command.
  const asked = guest.seen.slice(before).filter((c) => !c.startsWith("rm -f '/mnt/"));
  check("nothing changed: the last compile's PDF, and no pass",
        !!kept && kept.upToDate === true && kept.passes.length === 0 &&
        new TextDecoder().decode(kept.pdf) === new TextDecoder().decode(pdf), JSON.stringify(kept && kept.passes));
  eq("with its log, as a compile hands one back", [kept.log.pages, kept.log.errors.length, kept.converged], [12, 0, true]);
  eq("in two commands: the digest and one read", asked.length, 2);
  check("running nothing and clearing nothing", !asked.some((c) => /pdflatex|bibtex|for e in/.test(c)), JSON.stringify(asked));

  fdb = "b".repeat(32);
  const beforeChanged = guest.seen.length;
  const changed = await upToDate(guest, emulator, { job: "main", digest: slow.digest });
  eq("anything changed: no answer, after the one question", [changed, guest.seen.length - beforeChanged], [null, 1]);
  eq("and with no digest to compare, not even that",
     [await upToDate(guest, emulator, { job: "main", digest: null }), guest.seen.length - beforeChanged], [null, 1]);
}
{
  // Not a fixed point: a pass with an error, and the ceiling with a pass owed.
  const emulator = fakeEmulator({ "main.log": errLog, "main.pdf": new Uint8Array([1]) });
  const guest = scriptedGuest([[/pdflatex/, ["", 1]], [/^echo "fdb:/, [`fdb:${"c".repeat(32)}  -`, 0]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]], emulator);
  eq("a compile with an error takes no digest", (await compile(guest, emulator, { digestAfterMs: 0 })).digest, null);
  emulator.assets["main.log"] = new TextEncoder().encode(
    "This is pdfTeX, Version 3.141592653-2.6-1.55.0 (TeX Live 2024)\n" +
    "LaTeX Warning: Label(s) may have changed. Rerun to get cross-references right.\n\n" +
    "Output written on main.pdf (1 page, 9123 bytes).\n"
  );
  const ceiling = await compile(guest, emulator, { digestAfterMs: 0, maxPasses: 2 });
  eq("nor one the ceiling stopped with a pass owed", [ceiling.passes.length, ceiling.digest], [2, null]);
  check("neither asked the guest for one", !guest.seen.some((c) => c.startsWith('echo "fdb:')));
}
{
  // latex's PDF is the converter's, written after the passes, which a digest
  // taken with them would not describe: a DVI engine takes none, and is
  // never up to date.
  const emulator = fakeEmulator({ "main.log": dviLog, "main.dvi": new Uint8Array([0xd7, 0x01]) });
  const guest = scriptedGuest([
    [/&& latex /, ["", 0]],
    [/^grep -q .*citation/, ["", 1]],
    [/dvipdfmx/, () => { emulator.assets["main.pdf"] = new TextEncoder().encode("%PDF-1.5\n"); return ["", 0]; }],
    [/^echo "fdb:/, [`fdb:${"d".repeat(32)}  -`, 0]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);
  const dvi = await compile(guest, emulator, { compiler: "latex", digestAfterMs: 0 });
  eq("a DVI engine's compile takes no digest, its PDF made or not", [!!dvi.pdf, dvi.digest], [true, null]);
  eq("and is never up to date", await upToDate(guest, emulator, { compiler: "latex", digest: "d".repeat(32) }), null);
}
if (shell) {
  // The digest as the guest's shell answers it: by content, so files written
  // again with the same bytes are the same, and a same-size edit is not.
  const emulator = fakeEmulator({ "main.log": cleanLog, "main.pdf": new Uint8Array([1]) });
  const guest = scriptedGuest([[/pdflatex/, ["", 0]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]], emulator);
  await compile(guest, emulator, { digestAfterMs: 0 });
  const command = guest.seen.find((c) => c.startsWith('echo "fdb:'));
  const digestOf = (files) => (String(inProject(files, command).stdout).match(/fdb:([0-9a-f]{32})/) || [])[1] || null;
  const files = { "main.tex": "\\documentclass{article}\n", "main.pdf": "%PDF one\n" };
  const one = digestOf(files);
  check("the guest's shell answers a digest", /^[0-9a-f]{32}$/.test(one || ""), String(one));
  eq("the same bytes, written again, the same digest", digestOf(files), one);
  check("a same-size edit another", digestOf({ ...files, "main.tex": "\\documentclass{articlf}\n" }) !== one);
  check("and a new file another", digestOf({ ...files, "chapter.tex": "x\n" }) !== one);
} else {
  console.log("  SKIP  no POSIX shell here to run the digest on");
}

// ------------------------------------------------ an xref file that stands

/**
 * scriptedGuest() with modification times: a write onto the disk and a
 * `touch -c` move a file's time on, and xrefFresh()'s question is answered
 * from them -- newer than the source, and written from its .aux.
 */
function timedGuest(replies, emulator, mtime) {
  let clock = 100;
  const project = (path) => path.slice("/disk/project/".length);
  const inner = scriptedGuest([
    [/-newer/, (bare) => {
      const argv = words(bare);
      const file = argv[argv.indexOf("-name") + 1];
      const source = project(argv[argv.indexOf("-newer") + 1]);
      const bytes = emulator.assets[file];
      const header = bytes ? new TextDecoder().decode(bytes).split("\n")[0] : "";
      return ["", bytes && mtime[file] > mtime[source] && header.includes(argv[argv.indexOf("-qF") + 1]) ? 0 : 1];
    }],
    [/^touch -c /, (bare) => { mtime[project(words(bare)[2])] = ++clock; return ["", 0]; }],
    ...replies
  ], emulator);
  const run = async (command, options) => {
    const answer = await inner(command, options);
    const argv = words(command.replace(/; echo rc=\$\?$/, ""));
    if (argv[0] === "mkdir" && argv.includes("&&")) mtime[project(argv[argv.indexOf("cp") + 2])] = ++clock;
    return answer;
  };
  run.seen = inner.seen;
  return run;
}

console.log("\nan xref file whose labels did not move is touched, so its reader does not rebuild it");
{
  // The supplement's prose was edited and none of its labels moved. Its
  // compile wrote nothing, so the file stayed older than its source, and
  // every compile of the main text compiled the supplement again first --
  // and said the build had failed.
  const supplementAux = "\\newlabel{sup:capabilities}{{S-XIV}{9}{Provider Capabilities}{section.14}{}}\n";
  const current = xrefFile(labelsFromAux(supplementAux), "S", "Generated from supplement.aux by the compile chain");
  const emulator = fakeEmulator({
    "repo-as-root-disk.tex": new TextEncoder().encode(
      "\\makeatletter\n\\newcommand{\\Sref}[1]{\\@ifundefined{xr@S@#1}{??}{\\@nameuse{xr@S@#1}}}\n\\makeatother\n" +
      "\\InputIfFileExists{xref-supplement.tex}{}{}\n"),
    "supplement.tex": new TextEncoder().encode(
      "\\makeatletter\n\\newcommand{\\Mref}[1]{\\@ifundefined{xr@M@#1}{??}{\\@nameuse{xr@M@#1}}}\n\\makeatother\n" +
      "\\InputIfFileExists{xref-main.tex}{}{}\n"),
    "repo-as-root-disk.log": cleanLog,
    "repo-as-root-disk.aux": new TextEncoder().encode("\\newlabel{sec:loop}{{VII}{12}{The Loop}{section.7}{}}\n"),
    "repo-as-root-disk.pdf": new Uint8Array([1]),
    "supplement.log": cleanLog,
    "supplement.aux": new TextEncoder().encode(supplementAux),
    "supplement.pdf": new Uint8Array([1]),
    "xref-supplement.tex": new TextEncoder().encode(current)
  });
  const mtime = { "repo-as-root-disk.tex": 1, "xref-supplement.tex": 5, "supplement.tex": 10 };
  const replies = [
    [/pdflatex/, ["", 0]],
    [/^grep -q .*citation/, ["", 1]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ];
  const rounds = [];
  for (let round = 0; round < 2; round++) {
    const guest = timedGuest(replies, emulator, mtime);
    const steps = [];
    await compile(guest, emulator, { job: "repo-as-root-disk", onStep: (e) => steps.push(e) });
    rounds.push({ guest, steps });
  }
  const nested = ({ guest }) => guest.seen.filter((c) => c.includes("pdflatex") && c.includes("supplement.tex")).length;
  eq("the compile after the edit builds the supplement once", nested(rounds[0]), 1);
  check("whose unchanged file is touched", rounds[0].guest.seen.includes("touch -c '/disk/project/xref-supplement.tex'"),
        JSON.stringify(rounds[0].guest.seen.filter((c) => /touch/.test(c))));
  eq("and not rewritten", new TextDecoder().decode(emulator.assets["xref-supplement.tex"]), current);
  check("no build is reported failed", rounds.every(({ steps }) => !steps.some((e) => e.type === "xref-failed")));
  eq("the next compile finds it current, and builds nothing first", nested(rounds[1]), 0);
}

// ---------------------------------------------- what a compile reads, and how

console.log("\nwhat a compile reads comes back in few commands");
{
  // Every read was a test -f and a cp: the root sources one by one, the log
  // after each pass, then the PDF, its synctex and the .aux. Now an archive
  // each time (files.js readMany()), and the .aux only for a reader.
  const gz = readFileSync(new URL("./testdata/tex/warn.synctex.gz", import.meta.url));
  const emulator = fakeEmulator({
    "main.tex": new TextEncoder().encode("\\documentclass{article}\n\\input{intro}\n"),
    "intro.tex": new TextEncoder().encode("Intro.\n"),
    "main.log": cleanLog, "main.pdf": new Uint8Array([1]), "main.synctex.gz": new Uint8Array(gz),
    "main.aux": new TextEncoder().encode("\\relax\n")
  });
  const guest = scriptedGuest([[/pdflatex/, ["", 0]], [/^grep -q .*citation/, ["", 1]]], emulator);
  const result = await compile(guest, emulator, {});
  check("the PDF and its synctex came back", result.pdf instanceof Uint8Array && result.synctex !== null);
  eq("no test -f was sent", guest.seen.filter((c) => /^test -f/.test(c)).length, 0);
  eq("no project file was copied out on its own", guest.seen.filter((c) => /^cp '\/disk\/project\//.test(c)).length, 0);
  eq("the root sources, the log and the outputs: three reads",
     guest.tarCalls, [["main.tex", "intro.tex"], ["main.log"], ["main.pdf", "main.synctex.gz"]]);
  check("the .aux is not read when no document waits for its labels", !guest.tarred.includes("main.aux"));
}
{
  // A reader waits for this document's labels: the .aux and the xref file as
  // it stands come with the PDF.
  const emulator = fakeEmulator({
    "repo-as-root-disk.tex": new TextEncoder().encode(
      "\\makeatletter\n\\newcommand{\\Sref}[1]{\\@ifundefined{xr@S@#1}{}{}}\n\\makeatother\n" +
      "\\InputIfFileExists{xref-supplement.tex}{}{}\n"),
    "supplement.tex": new TextEncoder().encode(
      "\\makeatletter\n\\newcommand{\\Mref}[1]{\\@ifundefined{xr@M@#1}{}{}}\n\\makeatother\n" +
      "\\InputIfFileExists{xref-main.tex}{}{}\n"),
    "repo-as-root-disk.log": cleanLog,
    "repo-as-root-disk.aux": new TextEncoder().encode("\\newlabel{sec:loop}{{VII}{12}{The Loop}{section.7}{}}\n"),
    "repo-as-root-disk.pdf": new Uint8Array([1]),
    "xref-supplement.tex": new TextEncoder().encode("% current\n")
  });
  const guest = scriptedGuest([
    [/pdflatex/, ["", 0]], [/^grep -q .*citation/, ["", 1]], [/-newer/, ["xref-supplement.tex", 0]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);
  const result = await compile(guest, emulator, { job: "repo-as-root-disk" });
  eq("the artifact, its synctex, the .aux and the reader's xref file are one read",
     guest.tarCalls.at(-1),
     ["repo-as-root-disk.pdf", "repo-as-root-disk.synctex.gz", "repo-as-root-disk.aux", "xref-main.tex"]);
  eq("and the labels still travel", result.xrefs.map((x) => x.file), ["xref-main.tex"]);
}

console.log("\na file the body needs is installed, not blamed on the preamble format");
{
  // Everything the dump read was on the disk, so a missing file is the
  // body's. The pass used to run again without the format first -- a whole
  // pass, failing the same way -- before the install that fixes it.
  let installed = false;
  const emulator = fakeEmulator({ "main.tex": new TextEncoder().encode("\\documentclass{article}\n"),
    "main.pdf": new Uint8Array([1]), "main.log": missingLog });
  const guest = scriptedGuest([
    [/pdflatex/, () => { emulator.assets["main.log"] = installed ? cleanLog : missingLog; return ["", installed ? 0 : 1]; }],
    [/^grep -q .*citation/, ["", 1]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]
  ], emulator);
  const result = await compile(guest, emulator, {
    format: "/run/rrd-fmt/pre-1",
    autoInstall: {
      map: parseOwnerMap("newpkg.sty texmf-dist-newpkg\n"),
      install: async (names) => { installed = true; return { added: names }; }
    }
  });
  const passes = guest.seen.filter((c) => c.includes("pdflatex"));
  eq("two engine runs: the one that met the missing file, and the one after the install", passes.length, 2);
  check("both loaded the format", passes.every((c) => c.includes("-fmt=")), JSON.stringify(passes));
  eq("which is used and not rejected", result.format, { used: true, rejected: false });
  eq("and the compile is clean", result.log.errors.length, 0);
}

console.log("\nthe other document's passes load the stock format's uncompressed copy too");
{
  const emulator = fakeEmulator({
    "repo-as-root-disk.tex": new TextEncoder().encode(
      "\\makeatletter\n\\newcommand{\\Sref}[1]{\\@ifundefined{xr@S@#1}{}{}}\n\\makeatother\n" +
      "\\InputIfFileExists{xref-supplement.tex}{}{}\n"),
    "supplement.tex": new TextEncoder().encode(
      "\\makeatletter\n\\newcommand{\\Mref}[1]{\\@ifundefined{xr@M@#1}{}{}}\n\\makeatother\n" +
      "\\InputIfFileExists{xref-main.tex}{}{}\n"),
    "repo-as-root-disk.log": cleanLog, "repo-as-root-disk.pdf": new Uint8Array([1]),
    "supplement.log": cleanLog, "supplement.pdf": new Uint8Array([1])
  });
  const guest = scriptedGuest([[/pdflatex/, ["", 0]], [/^grep -q .*citation/, ["", 1]], [/-newer/, ["", 1]],
    [/^test -f /, (cmd) => { const p = tested(cmd); return ["", p && emulator.assets[p] ? 0 : 1]; }]], emulator);
  await compile(guest, emulator, { job: "repo-as-root-disk", baseFormat: "/run/rrd-fmt/base-pdflatex" });
  const nested = guest.seen.filter((c) => c.includes("pdflatex") && c.includes("supplement.tex"));
  check("the dependency's pass names the base format",
        nested.length > 0 && nested.every((c) => c.includes("/run/rrd-fmt/base-pdflatex")), JSON.stringify(nested));
}

console.log("\nwhat the status bar says of a compile's passes, and why that many");
{
  // "1 pass" with nothing said read as a setting of one pass; the tab's and
  // GitHub's compiles were one row named "pass 1" whatever they ran.
  const machine = (n, stopped) => passSummary({ passes: Array.from({ length: n }, (_, i) => ({ pass: i + 1 })), stopped });
  const one = machine(1, "settled");
  eq("one pass that settled", one.label, "1 pass");
  check("is said to be enough, the last compile's files already right", /enough/.test(one.why) && /already right/.test(one.why), one.why);
  check("with Clean the way to compile from scratch", /Clean compiles from scratch/.test(one.why), one.why);
  const three = machine(3, "settled");
  eq("three passes", three.label, "3 passes");
  check("stopped when the last changed nothing", /changed nothing/.test(three.why), three.why);
  check("an error says another pass would print it again", /print them again/.test(machine(1, "error").why));
  check("an unresolved reference says no pass resolves it", /no further pass/.test(machine(2, "unresolved").why));
  check("the ceiling says to compile again", /most passes/.test(machine(4, "ceiling").why) && /4/.test(machine(4, "ceiling").why));
  eq("a result without `stopped` still counts its passes", machine(2, undefined), { label: "2 passes", why: "" });
  check("a tooltip that names \\ref names it whole", [1, 2, 3].flatMap((n) => ["settled", "unresolved", "error", "ceiling"].map((w) => machine(n, w).why))
    .every((why) => !why.includes("\r") && !/(^|[^\\])\bef\b/.test(why)));
  const upToDate = passSummary({ upToDate: true, passes: [] });
  eq("nothing changed: up to date", upToDate.label, "up to date");
  check("and no pass ran", /no pass ran/.test(upToDate.why), upToDate.why);

  const tab = (runs, skipped) => passSummary({ backend: "busytex", passes: [{ pass: 1, runs, skipped }] });
  eq("the tab counts its TeX runs", tab(3, 0).label, "3 TeX runs");
  check("BusyTeX runs TeX until another run would print the same", /^BusyTeX, in this tab, runs TeX until/.test(tab(3, 0).why), tab(3, 0).why);
  check("and names the runs it left out as repeats", /left out 2 runs that would have repeated/.test(tab(1, 2).why), tab(1, 2).why);
  check("one run is said to be enough", /One was enough/.test(tab(1, 2).why));
  check("no repeats, nothing said of them", !/left out/.test(tab(3, 0).why));
  eq("a worker that did not count", tab(null, 0).label, "compiled in the tab");
  const github = (runs) => passSummary({ backend: "github", passes: [{ pass: 1, runs }] });
  eq("GitHub's latexmk runs, counted", github(2).label, "2 TeX runs");
  check("said to be latexmk's", /^Latexmk, on GitHub, runs TeX until/.test(github(2).why), github(2).why);
  eq("latexmk with nothing to run", github(0).label, "no TeX run");
  check("says nothing changed", /found nothing changed/.test(github(0).why), github(0).why);
  eq("latexmk's output not read", github(null).label, "built on GitHub");
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log("failing: " + failures.join(", "));
  process.exit(1);
}
