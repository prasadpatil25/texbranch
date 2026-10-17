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

import { readFileSync } from "node:fs";
import { compile } from "./tex/compile.js";
import { parseOwnerMap } from "./tex/packages.js";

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
 * A guest whose replies route by the file being copied. The compile chain
 * pulls artifacts the same way for every one of them: test -f, cp to the
 * share, rm. Whichever file the cp names decides which bytes the share
 * receives, which is how the emulator learns what the guest "produced".
 */
function scriptedGuest(replies, emulator) {
  const seen = [];
  const run = async (command) => {
    const bare = command.replace(/; echo rc=\$\?$/, "");
    seen.push(bare);

    // Every cp to the share hands over the asset that path names. The share
    // name stops at whitespace: the command carries a 2>&1 the shell eats.
    const cp = bare.match(/^cp \/disk\/project\/(\S+) \/mnt\/(\S+?)(?:\s+2>&1)?$/);
    if (cp && emulator.assets[cp[1]]) {
      emulator.files.set(cp[2], emulator.assets[cp[1]]);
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

    const echoed = bare.match(/.{1,80}/g).join("\n");
    const body = [echoed, reply].filter(Boolean).join("\n");
    return `${body}\nrc=${code}`;
  };
  run.seen = seen;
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
    [/^grep -q .*citation/, ""],          // aux records citations
    // Bibtex is what turns the next pass's log into a clean one, so the
    // fixture swaps at exactly that moment -- which is also when a real run's
    // citations clear.
    [/bibtex/, () => { emulator.assets["main.log"] = cleanLog; return ["", 0]; }],
    [/^test -f /, (bare) => {
      const m = bare.match(/main\.(log|pdf|synctex\.gz)$/);
      return ["", m && emulator.assets[`main.${m[1]}`] ? 0 : 1];
    }]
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
  eq("the steps say what happened", steps.filter((t) => t === "pass").length, 2);
  check("bibtex was one of them", steps.includes("bibtex"));

  const pdflatexCommands = guest.seen.filter((c) => c.includes("pdflatex"));
  check("pdflatex ran inside the chroot", pdflatexCommands.every((c) => c.startsWith("chroot /disk")));
  check("with nonstopmode and synctex",
        pdflatexCommands.every((c) => c.includes("-interaction=nonstopmode -synctex=1")));
  check("every console line stayed short", guest.seen.every((c) => c.length < 200));
}

console.log("\na document with no bibliography needs no bibtex");
{
  const emulator = fakeEmulator({ "main.log": cleanLog, "main.pdf": new Uint8Array([1]) });
  const guest = scriptedGuest([
    [/pdflatex/, ["", 0]],
    [/^grep -q .*citation/, ["", 1]],     // aux records nothing
    [/^test -f /, (bare) => {
      const m = bare.match(/main\.(log|pdf|synctex\.gz)$/);
      return ["", m && emulator.assets[`main.${m[1]}`] ? 0 : 1];
    }]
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
    [/^test -f /, (bare) => {
      const m = bare.match(/main\.(log|pdf|synctex\.gz)$/);
      return ["", m && emulator.assets[`main.${m[1]}`] ? 0 : 1];
    }]
  ], emulator);

  const result = await compile(guest, emulator, {});
  eq("one pass", result.passes.length, 1);
  eq("the error was read", result.log.errors.length, 1);
  eq("error's line number", result.log.errors[0].line, 4);
  eq("not converged", result.converged, false);
  check("but the PDF it still wrote came back", result.pdf instanceof Uint8Array);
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
    [/^test -f /, (bare) => {
      const m = bare.match(/main\.(log|pdf|synctex\.gz)$/);
      return ["", m && emulator.assets[`main.${m[1]}`] ? 0 : 1];
    }]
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
    [/^test -f /, (bare) => {
      const m = bare.match(/main\.(log|pdf|dvi|synctex\.gz)$/);
      return ["", m && emulator.assets[`main.${m[1]}`] ? 0 : 1];
    }]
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
    [/^test -f /, (bare) => {
      const m = bare.match(/main\.(log|pdf|dvi|synctex\.gz)$/);
      return ["", m && emulator.assets[`main.${m[1]}`] ? 0 : 1];
    }]
  ], emulator);

  const steps = [];
  const result = await compile(guest, emulator, { compiler: "latex", onStep: (e) => steps.push(e) });

  eq("there is no PDF", result.pdf, null);
  check("the DVI is the artifact", result.dvi instanceof Uint8Array);
  const convert = steps.find((e) => e.type === "convert");
  eq("the failed conversion is reported", convert && convert.code, 127);
  eq("with the engine that was missing", convert && convert.engine, "dvipdfmx");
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
    [/^test -f /, (bare) => {
      const m = bare.match(/main\.(log|pdf|synctex\.gz)$/);
      return ["", m && emulator.assets[`main.${m[1]}`] ? 0 : 1];
    }]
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
    [/^test -f /, (bare) => {
      const m = bare.match(/main\.(log|pdf|synctex\.gz|tex)$/);
      return ["", m && emulator.assets[`main.${m[1]}`] ? 0 : 1];
    }]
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
    [/^test -f /, (bare) => {
      const m = bare.match(/main\.(log|pdf|synctex\.gz|tex)$/);
      return ["", m && emulator.assets[`main.${m[1]}`] ? 0 : 1];
    }]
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
    [/^test -f /, (bare) => {
      const m = bare.match(/main\.(log|pdf|synctex\.gz|tex)$/);
      return ["", m && emulator.assets[`main.${m[1]}`] ? 0 : 1];
    }]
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
    [/^test -f /, (bare) => {
      const m = bare.match(/main\.(log|pdf|synctex\.gz|tex)$/);
      return ["", m && emulator.assets[`main.${m[1]}`] ? 0 : 1];
    }]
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
    [/^test -f /, (bare) => {
      const m = bare.match(/main\.(log|pdf|synctex\.gz|tex)$/);
      return ["", m && emulator.assets[`main.${m[1]}`] ? 0 : 1];
    }]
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
    [/^test -f /, (bare) => {
      const m = bare.match(/main\.(log|pdf|synctex\.gz|tex)$/);
      return ["", m && emulator.assets[`main.${m[1]}`] ? 0 : 1];
    }]
  ], emulator);

  const result = await compile(guest, emulator, {});
  eq("one pass", result.passes.length, 1);
  eq("run exactly once", result.passes[0].attempts, 1);
  eq("no installs to report", result.installs, []);
  eq("the file is still listed missing", result.log.missingFiles, ["newpkg.sty"]);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log("failing: " + failures.join(", "));
  process.exit(1);
}
