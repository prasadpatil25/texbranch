// Running the compiler over a project, and bringing back what it produced.
//
// The chain is the paper's own, minus the parts a machine can decide for
// itself: pdflatex until the document settles, with bibtex between the first
// pass and the second whenever the first pass recorded citations. That is not
// a fixed count but a convergence test, because a document without references
// settles after one pass and a document with a table of contents needs three,
// and a compile panel that spends thirty seconds proving a two-second document
// is finished has the wrong shape.
//
// Which engine runs is a project setting, named the way Overleaf names its
// four (COMPILERS in profile.js). The name picks a command line; the chain --
// convergence test, bibtex, log reading -- is the same for all of them. The
// one shape change is latex, whose artifact is a DVI: the chain converts it
// with dvipdfmx the way Overleaf's latexmk -pdfdvi does, and hands the DVI
// itself back when the machine has no converter.
//
// The loop reads the log after every pass rather than trusting the exit code.
// pdflatex exits 0 with undefined citations -- that is what makes the gate's
// "no errors but the PDF is wrong" case real -- and exits 1 for a missing
// backslash while still writing a usable log. The log is the only honest
// signal, which is what src/tex/log.js exists to read.
//
// The engine's console copy of that transcript is discarded on every pass
// (`> /dev/null`): every byte crosses the serial line at the measured ~56 KB/s
// (spikes/tex/compile-cost.mjs prices 1 MB at 15-20 s against 1-2 s through a
// file), a typical pass prints its ~40 KB log in about a second, and a log
// that balloons pays that bill for output nothing parses. Stderr stays, so a
// missing engine still explains itself in the 127 path below.
//
// A log that names a file that is not installed -- `File `foo.sty' not found`
// -- is the one error that does not have to be final. When the caller passes
// an autoInstall -- the machine's owner map and a way to install from its
// local repository -- the chain installs what the file needs and runs the pass
// again, bounded by what was actually installed: a package that does not
// resolve the file ends the round rather than repeating a pass whose outcome
// is already known. The document's own imports -- and the font families it
// names, which LuaTeX would otherwise hunt for mid-pass by rebuilding its
// font database -- are resolved first, so a package a document declares is
// usually on the disk before the first pass runs at all.
//
// Everything moves through the 9p share. A log is kilobytes and the console's
// tail window is 400 characters, so the guest copies artifacts to /mnt and the
// browser reads them from there; only the short commands that do the copying
// ever touch the serial line.
//
// A project whose documents point into one another has a second kind of
// input and output. The pointers -- \Sref reads xr@S@, \Mref reads xr@M@ --
// are defined by the xref-*.tex files src/tex/xref.js generates from the
// other document's .aux, so the chain rebuilds them around the passes: a
// document this one reads numbers from is compiled first when its xref file
// is missing or older than that document's source (one level deep; the pair
// is mutual and the recursion has to stop somewhere), and afterwards this
// document's own labels are written out for the readers that name it. A
// project whose sources never mention xref -- every single-document project
// -- builds nothing first and writes nothing after, but finding that out is
// not free: the scan lists the project and reads each of its root .tex files
// on every compile.
//
// A pass is owed while one could change the page, and only then. The log
// asks for one ("Label(s) may have changed"), or a tool between the passes
// wrote an output the last pass did not read -- bibtex's .bbl among them:
// a .bib edit used to stop after a clean pass 1 that typeset the previous
// bibliography. Undefined references and citations ask for one too, unless
// the pass wrote back the very .aux it read: the next pass would read the
// same and print the same, so a draft's one dangling \ref used to cost
// every compile the whole pass ceiling. And a pass owes one when it rewrote
// a file it read back that LaTeX never warns about (READ_BACK): a first
// compile's table of contents was empty, and a new section was missing from
// it until the compile after.
//
// A compile that would change nothing is not run. One that ended with
// nothing owed, its passes long enough for a skip to pay (`digestAfterMs`),
// digests what it left (projectDigest()); the page keeps the digest, and
// asks the disk for the same one before the next compile (upToDate()):
// unchanged, the PDF on the disk is what the passes would write again, and
// it is the answer, with no pass. On a user's machine the ETSII thesis's
// first compile after a boot, nothing changed since its last, was a 335 s
// pass that wrote the PDF the disk already held.

import { MOUNTPOINT, MountError, MISSING, rc } from "../guest/fs.js";
import { inside, TL_LOCAL_DB } from "../guest/alpine.js";
import { parse as parseLog } from "./log.js";
import { parseBytes as parseSynctex } from "./synctex.js";
import { readMany, list, write, quote, importLines, scriptOutput, shellPrograms, PROJECT_DIR, PROJECT_IN_CHROOT } from "./files.js";
import { labelsFromAux, xrefFile, targets as xrefTargets, dependencies as xrefDependencies } from "./xref.js";
import { checkJob, compilerSpec, BIBTEX, DEFAULT_COMPILER } from "./profile.js";
import { planInstall, texImports, texFonts, texBiblatexStyles, texBabelLanguages } from "./packages.js";
import { decodeCaretEscapes } from "./bibtex8.js";

/**
 * Compile a project until it settles, or until the pass limit says stop.
 *
 * @param {Function} run the guest runner
 * @param {{create_file: Function, read_file: Function}} emulator the 9p side
 * @param {Object} options
 * @param {string} [options.job] the main file's name, without .tex
 * @param {string} [options.compiler] one of the four Overleaf names
 *   (COMPILERS in profile.js); an unknown name is refused before any command
 *   runs, and the default is pdflatex, as on Overleaf
 * @param {number} [options.maxPasses] ceiling on engine runs
 * @param {boolean} [options.wantBibtex] set false for a project with no bibliography
 * @param {number} [options.timeoutMs] ceiling on each guest command
 * @param {{map: Map<string, string[]>, install: (names: string[]) => Promise<{added: string[]}>, maxRounds?: number}|null} [options.autoInstall]
 *   the owner map and installer that let a missing file become an installed
 *   package; null (the default) leaves a missing file an error, as before
 * @param {boolean} [options.buildDependencies] set false on the nested compile
 *   of another document, which must not chase the mutual relationship back
 * @param {string|null} [options.format] a preamble format for this job, as the
 *   chroot path without .fmt (src/tex/preamble.js), which every pass loads
 *   instead of reading the preamble; a pass that fails with it is run again
 *   without it, and the format is reported rejected when that one succeeds
 * @param {string|null} [options.baseFormat] the stock format's uncompressed
 *   copy, the same way, loaded by the passes that have no preamble format
 * @param {{run: (request: {job: string, bcf: Uint8Array, files: Array<{path: string, contents: Uint8Array}>}) => Promise<{bbl: Uint8Array, output: string}>}|null} [options.biber]
 *   a runner for a machine that has no biber (src/tex/biber.js): it takes the
 *   job's .bcf and the project's .bib files and returns the .bbl the next pass
 *   reads. null (the default) leaves a missing biber final, as before
 * @param {number|null} [options.digestAfterMs] a compile whose passes took
 *   at least this long, and that ended with nothing owed, digests what it
 *   left for the next one to compare (upToDate()); null (the default) never
 * @param {boolean} [options.haltOnError] stop each pass at its first error
 *   (`-halt-on-error`), as Overleaf's "Stop on first error": the error sooner,
 *   no PDF. Off (the default), a pass runs to the end of the document past
 *   its errors in nonstop mode -- on the emulated machine, minutes for a
 *   thesis whose first error is on page one. The chain stops going round
 *   once a pass has errors either way.
 * @param {(event: Object) => void} [options.onStep]
 * @returns {Promise<{
 *   job: string,
 *   compiler: string,
 *   passes: Array<{pass: number, ms: number, code: number, attempts: number}>,
 *   bibtex: {ran: boolean, code: number|null, ms: number}|null,
 *   convert: {ran: boolean, code: number|null, ms: number}|null,
 *   installs: Array<{pass: number, packages: string[], added: string[], reasons: Object}>,
 *   xrefs: Array<{file: string, from: string, labels: number}>,
 *   log: Object, parsed by src/tex/log.js
 *   logText: string, the last pass's transcript as the engine wrote it
 *   pdf: Uint8Array|null,
 *   dvi: Uint8Array|null,
 *   synctex: Object|null,
 *   converged: boolean,
 *   stopped: "settled"|"unresolved"|"error"|"ceiling", why the passes
 *     stopped: nothing owed, only references no pass can resolve, an error
 *     (another pass prints it again), or `maxPasses`
 *   format: {used: boolean, rejected: boolean},
 *   programs: Array<Object>, what the machine has of the programs a failed
 *     compile ran through shell escape (shellPrograms() in files.js)
 *   digest: string|null, what the compile left (projectDigest()), when
 *     `digestAfterMs` asked and the compile ended with nothing owed
 *   digestMs: number|null, what taking it cost
 *   totalMs: number
 * }>}
 */
export async function compile(run, emulator, {
  job = "main", compiler = DEFAULT_COMPILER, maxPasses = 4, wantBibtex = true,
  onStep = () => {}, timeoutMs = 900000, autoInstall = null, buildDependencies = true,
  format = null, baseFormat = null, biber = null, digestAfterMs = null, haltOnError = false
} = {}) {
  // The name is the user's; the command it selects is looked up, not built
  // from the name, so an unknown one is refused before the shell sees it.
  const spec = compilerSpec(compiler);
  const engine = spec.command.split(" ")[0];
  checkJob(job);
  const started = Date.now();
  const passes = [];
  const installs = [];

  // stdout to /dev/null (header): the .log on the disk is what readLog reads.
  // The job name is quoted: it is the user's, spaces and dots included. A
  // preamble format, while it is trusted, rides every pass; without one, the
  // stock format's uncompressed copy does (`baseFormat`, src/tex/preamble.js
  // plainBase()) -- the same bytes, a third of start-up sooner, so a pass
  // that fails with it is not retried without it.
  let preamble = format;
  const formatOutcome = { used: false, rejected: false };
  const runPass = () => inside(
    run,
    `cd ${PROJECT_IN_CHROOT} && ${spec.command}` +
    (haltOnError ? " -halt-on-error" : "") +
    ((preamble || baseFormat) ? ` -fmt=${quote(preamble || baseFormat)}` : "") +
    ` ${quote(`${job}.tex`)} > /dev/null`,
    { timeoutMs }
  );
  // One command a read (files.js readMany()), where read() was a test -f and
  // a cp: a log is read after every pass and every retry of one. The last
  // one's text is kept for the page's view of it (`logText`).
  let logText = "";
  const readLog = async () => {
    const bytes = (await readMany(run, emulator, [`${job}.log`])).get(`${job}.log`);
    if (!bytes) throw new MountError(MISSING, `${job}.log is not in the project.`);
    logText = new TextDecoder().decode(bytes);
    return parseLog(logText);
  };

  /**
   * Install one plan and report it. Whether anything actually landed is the
   * only reason to run the pass again, so that is what this returns.
   */
  const install = async (plan, pass) => {
    const record = { pass, packages: plan.packages, added: [], reasons: Object.fromEntries(plan.reasons) };
    try {
      const { added } = await autoInstall.install(plan.packages);
      record.added = added || [];
    } catch (err) {
      installs.push(record);
      onStep({ type: "install-failed", pass, packages: plan.packages, message: err.message });
      return false;
    }
    installs.push(record);
    onStep({
      type: "installed", pass, packages: plan.packages, added: record.added,
      files: [...new Set([...plan.reasons.values()].flat())]
    });
    return record.added.length > 0;
  };

  // The project's file list, read once: the import plan wants the names of
  // the packages and classes the project ships, and the xref scan below wants
  // its root documents.
  let listing = null;
  const projectList = () => (listing ??= list(run, emulator));

  // The root .tex sources, read once and together: the import plan wants
  // the document's own text and the xref scan every root document's, and
  // they came off the disk one read() each -- two round trips a file, on
  // every compile, for a scan that finds nothing in a single-document
  // project. One archive now (readMany()), whatever their number. Sources do
  // not change during a compile (the xref files the chain writes are not
  // sources, and are not read here).
  let rootReads = null;
  const rootSources = () => (rootReads ??= (async () => {
    const roots = (await projectList()).filter((file) => !file.includes("/") && /\.tex$/i.test(file));
    const names = [...new Set([`${job}.tex`, ...roots.filter((file) => !file.startsWith("xref-"))])];
    return readMany(run, emulator, names);
  })());
  const readSource = async (path) => (await rootSources()).get(path) ?? null;

  // The imports the project declares, and the font families it names, before
  // the first pass: a head start, not the authority. What packages pull in
  // transitively is only visible to pdflatex, and the log loop below is what
  // sees it. Every source is scanned, not only the main document: an import
  // in an \input chapter or a shipped class used to surface one failed pass
  // at a time (TeX in nonstop mode stops at the first missing file), and the
  // fourth was past the retry limit. The main document is still read whole,
  // for an import or a font whose braces span lines. A name the project ships
  // itself -- altacv.cls beside the résumé -- is the project's, and is not
  // installed over it. Fonts matter most under LuaLaTeX and XeLaTeX: a family
  // that is not on the disk makes the engine rebuild its font database
  // mid-pass looking for it, and pays that again if the install only lands
  // afterwards.
  if (autoInstall) {
    const source = await readSource(`${job}.tex`);
    const text = (source ? new TextDecoder().decode(source) : "") + "\n" +
      await importLines(run, emulator);
    const shipped = new Set((await projectList())
      .map((file) => file.split("/").pop())
      .filter((name) => /\.(sty|cls)$/i.test(name))
      .map((name) => name.replace(/\.(sty|cls)$/i, "")));
    const plan = planInstall({
      map: autoInstall.map,
      imports: texImports(text).filter((name) => !shipped.has(name)),
      fonts: texFonts(text),
      files: [...texBiblatexStyles(text), ...texBabelLanguages(text)],
      installable: autoInstall.installable
    });
    if (plan.packages.length) await install(plan, 0);
  }

  // One scan of the project's root .tex files serves both ends of the xref
  // scheme: who this compile depends on, and who is waiting for its labels.
  // Root .tex documents only -- any name the user picked, since the reads are
  // quoted like every other path -- and the xref-*.tex files are this module's
  // own output and never carry probes.
  const projectSources = (() => {
    let pending = null;
    return () => (pending ??= (async () => {
      const sources = [];
      for (const file of await projectList()) {
        if (file.includes("/") || !/\.tex$/i.test(file) || file.startsWith("xref-")) continue;
        const bytes = await readSource(file);
        if (bytes) sources.push({ name: file.slice(0, -4), text: new TextDecoder().decode(bytes) });
      }
      return sources;
    })());
  })();

  // A document this one reads numbers from is built before the passes when
  // its xref file is missing or older than that document's source -- the same
  // freshness test latexmk applies to an index. One level: that compile is
  // told not to build its own dependencies, and it writes this compile's
  // input on its way out.
  const dependencies = buildDependencies ? xrefDependencies(await projectSources(), job) : [];
  if (buildDependencies) {
    for (const dep of dependencies) {
      if (await xrefFresh(run, dep)) continue;
      onStep({ type: "xref-build", job: dep.job, file: dep.file });
      // A dependency that will not build is not a reason to refuse the
      // document the user asked for: its pointers print ?? and the events
      // say why.
      try {
        // The stock format's uncompressed copy is the compiler's, not the
        // document's, so the other document's passes load it too.
        await compile(run, emulator, {
          job: dep.job, compiler, maxPasses, wantBibtex, timeoutMs, autoInstall, baseFormat, biber,
          haltOnError, buildDependencies: false,
          onStep: (event) => onStep({ ...event, dependency: dep.job })
        });
      } catch (err) {
        // A Stop is not the dependency failing: it ends this compile too.
        if (err.cancelled) throw err;
        onStep({ type: "xref-failed", job: dep.job, file: dep.file, message: err.message });
        continue;
      }
      if (!await xrefFresh(run, dep)) onStep({ type: "xref-failed", job: dep.job, file: dep.file });
    }
  }

  const xrefs = [];
  let log = null;
  let bibtex = null;
  const tools = [];

  // What the artifact looked like before this compile, and the tool inputs
  // cleared so that whatever exists after pass 1 is pass 1's. See prepare().
  const artifact = `${job}.${spec.writes === "dvi" ? "dvi" : "pdf"}`;
  const before = await prepare(run, job, artifact);
  // A bibliography whose tool is not on the machine can never resolve its
  // citations; passes spent waiting for them are passes that change nothing.
  let citationsFinal = false;
  let rerun = false;
  // The tool inputs pass 1 produced, their digests (and the outputs') when
  // the tools last ran, and the glossaries the document declares.
  let indexed = [];
  let digests = new Map();
  let glossaries = [];
  // The digest of the .aux the next pass reads: the previous compile's
  // before pass 1, then each pass's own. null is unknown, which never
  // settles anything.
  let auxRead = before.aux;
  // The read-back files the next pass reads (READ_BACK), ext -> digest
  // prefix: the previous compile's before pass 1, then each pass's own.
  let readBack = before.readBack;
  // Whether the passes stopped because nothing was owed -- another would
  // print the same -- and not at an error or the ceiling.
  let fixed = false;
  // And which of those it was, for the page to say beside the passes'
  // count: one pass is the usual answer when the last compile's files were
  // already right, and the count alone read as if only one ever ran.
  let stopped = "ceiling";
  // Whether the last pass ended in a crash, half-way through its PDF.
  let broken = false;

  for (let pass = 1; pass <= maxPasses; pass++) {
    rerun = false;
    const passStarted = Date.now();
    let result = await runPass();
    if (result.code === 127) {
      throw new Error(
        `${engine} is not installed on this machine. ${result.output.trim()}`
      );
    }
    log = await readLog();

    // A pass that failed while loading the preamble from a format is run
    // again the ordinary way. If that one is clean, the format was the
    // problem -- a package that does not survive a dump -- and the caller
    // hears it is rejected; if not, the error is the document's own. The rest
    // of the compile goes on without the format either way. Not for a file
    // that is not installed: everything the dump read was on the disk, so the
    // missing one is the body's, the install loop below is its answer, and
    // the whole pass this spent without the format failed the same way.
    // A crash is a failure too, though its log only stops: a shading a format
    // had lost ended pdfTeX with a segmentation fault, and read by its errors
    // alone the pass was clean, its PDF of 208 bytes the compile's.
    if (preamble) {
      formatOutcome.used = true;
      if ((log.errors.length || crashed(result.code)) && !log.missingFiles.length) {
        preamble = null;
        result = await runPass();
        log = await readLog();
        if (!log.errors.length && !crashed(result.code)) {
          formatOutcome.rejected = true;
          onStep({ type: "format-rejected", pass, format });
        }
      }
    }

    // A missing file gets the install-and-retry treatment before its block is
    // taken as final. Bounded twice over: by the round limit, and by what was
    // actually installed -- an installation that changed nothing ends the
    // round rather than repeating a pass whose outcome is already known.
    let attempts = 0;
    const maxRounds = autoInstall ? (autoInstall.maxRounds ?? 3) : 0;
    while (autoInstall && log.missingFiles.length && attempts < maxRounds) {
      const plan = planInstall({
        map: autoInstall.map, missingFiles: log.missingFiles, installable: autoInstall.installable
      });
      if (plan.unresolved.length) onStep({ type: "missing", pass, files: plan.unresolved });
      if (!plan.packages.length) break;
      if (!await install(plan, pass)) break;
      attempts++;
      result = await runPass();
      log = await readLog();
    }

    // A crash of the engine's own is an error like any other, and the PDF it
    // was writing is not one (below).
    broken = crashed(result.code);
    if (broken && !log.errors.length) {
      log.errors.push({ message: `${engine} crashed (exit code ${result.code})`, file: null, line: null, excerpt: "" });
    }

    const ms = Date.now() - passStarted;
    passes.push({ pass, ms, code: result.code, attempts: attempts + 1 });
    onStep({
      type: "pass", pass, ms, code: result.code,
      errors: log.errors.length, attempts: attempts + 1
    });

    // A hard error does not clear by rerunning: the same missing backslash is
    // missing on every pass. But a pass that wrote its pages past one still
    // has citations and a table of contents to come, and stopped here, one
    // stray command left a new document's every citation [?] for as long as
    // it stood, where GitHub's latexmk -f and the tab resolve them. So the
    // passes go on while something they read has moved (below), and only
    // while they are quick: past ERROR_PASS_MS each, the error comes first.
    const failed = log.errors.length > 0;
    if (failed && (haltOnError || !log.pages || ms > ERROR_PASS_MS)) { stopped = "error"; break; }

    // The digest of the .aux this pass wrote, when a question below already
    // asked for it; undefined when nothing has asked yet. And the read-back
    // files it wrote, when asked: after pass 1 always, after a later pass
    // only when there are any (a document without a table of contents pays
    // nothing for the question).
    let auxWritten;
    let readBackWritten = null;

    // The programs a document can ask for between passes, the way latexmk
    // runs them: bibtex for \citation lines, biber for biblatex, makeindex
    // for \makeindex, makeglossaries for glossaries, makeindex with nomencl's
    // style for \makenomenclature. Each one's input exists after pass 1 only
    // if pass 1 wrote it (prepare() cleared the old ones), and a pass after
    // the tool is owed whether or not the log asks for one -- an index
    // changes no warning, and neither does a .bib edit -- unless the tool
    // wrote exactly the output pass 1 already read.
    if (pass === 1) {
      const outcome = await runTools(run, emulator, job, { timeoutMs, onStep, bibtex: wantBibtex, biber });
      tools.push(...outcome.tools);
      if (outcome.bibtex) bibtex = outcome.bibtex;
      rerun = outcome.changed;
      if (outcome.citationsFinal) citationsFinal = true;
      indexed = outcome.inputs;
      digests = outcome.digests;
      glossaries = outcome.glossaries;
      auxWritten = outcome.aux;
      readBackWritten = outcome.readBack;
    } else if (indexed.length || readBack.size) {
      // A later pass can move what the tools read: page numbers shift once a
      // table of contents or the index itself takes pages, and the .idx that
      // makeindex sorted names the old pages. latexmk reruns a tool whose
      // input changed; so does this. By content, not time -- every pass
      // rewrites the .idx, mostly with the same bytes. The read-back files
      // ride the same question once a pass has written any.
      const now = (await toolState(run, emulator, job,
        [...indexed, "aux", ...(readBack.size ? READ_BACK : [])])).digests;
      auxWritten = now.get("aux") ?? null;
      if (readBack.size) readBackWritten = readBackOf(now);
      const moved = indexed.filter((ext) => now.get(ext) && now.get(ext) !== digests.get(ext));
      if (moved.length) {
        onStep({ type: "tool-rerun", pass, inputs: moved });
        const outcome = await runTools(run, emulator, job, {
          timeoutMs, onStep, only: new Set(moved), glossaries, before: digests, biber
        });
        tools.push(...outcome.tools);
        rerun = outcome.changed;
        for (const [ext, digest] of outcome.digests) digests.set(ext, digest);
      }
    }

    // A table of contents, a list of figures, beamer's navigation: written
    // at the end of a pass and typeset by the next, and LaTeX says nothing
    // when one moves. Rewritten with other bytes than the pass read, another
    // pass is owed -- latexmk's test, by content.
    if (readBackWritten) {
      const moved = movedReadBack(readBack, readBackWritten);
      if (moved.length) {
        rerun = true;
        onStep({ type: "read-back", pass, files: moved.map((ext) => `${job}.${ext}`) });
      }
      readBack = readBackWritten;
    }

    if (!rerun && settled(log, { citationsFinal })) {
      fixed = true;
      stopped = "settled";
      break;
    }
    if (failed && ((!rerun && !asksRerun(log) && !unresolved(log, { citationsFinal })) || pass === maxPasses)) {
      stopped = "error";
      break;
    }
    if (pass === maxPasses) break;

    // Undefined references or citations are all that is left, and the next
    // pass would read the .aux this one wrote. If that is the .aux this pass
    // read, nothing it reads has moved -- the tools owe nothing, LaTeX asks
    // for no rerun -- and it prints the same: a \ref to a label that does
    // not exist, a key the .bib lacks. Asked only when something is
    // unresolved, so a document that settles pays no round trip for it.
    if (unresolved(log, { citationsFinal })) {
      if (auxWritten === undefined) auxWritten = (await toolState(run, emulator, job, ["aux"])).digests.get("aux") ?? null;
      if (failed && !rerun && !asksRerun(log) && (auxWritten === null || auxWritten === auxRead)) {
        stopped = "error";
        break;
      }
      if (!rerun && !asksRerun(log) && auxWritten !== null && auxWritten === auxRead) {
        onStep({
          type: "unresolved", pass,
          references: log.references.map((r) => r.name),
          citations: citationsFinal ? [] : log.citations.map((c) => c.name)
        });
        fixed = true;
        stopped = "unresolved";
        break;
      }
    }
    auxRead = auxWritten ?? null;
  }

  // Artifacts come back through the share. The PDF and the synctex file may
  // not exist -- a fatal error writes neither -- and a missing one is reported
  // as null rather than as a failure to compile, because the log already says
  // what went wrong.
  //
  // An engine that writes a DVI instead of a PDF gets the same treatment
  // Overleaf gives its LaTeX option: the DVI is handed to dvipdfm(x) so the
  // output is still a PDF whenever the machine can convert, and the DVI
  // itself is the artifact when it cannot. The conversion runs only after a
  // fresh DVI exists, so a PDF left in the project by an earlier pdflatex
  // run cannot masquerade as this compile's output.
  //
  // And the artifact must be this compile's. A fatal error writes no PDF, but
  // pdflatex does not delete the last one either, so a failed compile used to
  // hand the viewer -- and Publish -- the previous run's PDF as if it were
  // current. The signature taken before pass 1 is the test: an artifact whose
  // size and nanosecond mtime did not move was not written now. Its synctex
  // is the same age and is left with it.
  //
  // What comes back comes back together (readMany()): the artifact and its
  // synctex, and -- only when a document waits for this one's labels -- the
  // .aux and the xref files as they stand. Each used to be a read() of its
  // own, a test -f and a cp, and the .aux was read on every clean compile for
  // a project that has no reader of it.
  let pdf = null;
  let dvi = null;
  let convert = null;
  const stale = broken || !await written(run, artifact, before.signature);
  const targets = !log.errors.length ? xrefTargets(await projectSources(), job) : [];
  const wanted = [
    ...(stale ? [] : [artifact, `${job}.synctex.gz`]),
    ...(targets.length ? [`${job}.aux`, ...targets.map((target) => target.file)] : [])
  ];
  const outputs = wanted.length ? await readMany(run, emulator, [...new Set(wanted)]) : new Map();
  if (stale) {
    onStep({ type: "stale", file: artifact });
  } else if (spec.writes === "dvi") {
    dvi = outputs.get(`${job}.dvi`) ?? null;
    if (dvi) {
      const convertStarted = Date.now();
      const converted = await inside(
        run, `cd ${PROJECT_IN_CHROOT} && ${spec.pdfFrom} ${quote(`${job}.dvi`)}`, { timeoutMs }
      );
      // Its name and its own last words travel with the exit code: a failed
      // conversion was reported as the converter not being installed, whatever
      // the code -- a missing font is a dvipdfmx failure too.
      convert = {
        ran: true, code: converted.code, ms: Date.now() - convertStarted,
        engine: spec.pdfFrom.split(" ")[0], output: converted.code === 0 ? "" : converted.output.trim().slice(-300)
      };
      if (converted.code === 0) {
        pdf = (await readMany(run, emulator, [`${job}.pdf`])).get(`${job}.pdf`) ?? null;
      }
      onStep({
        type: "convert", code: convert.code, ms: convert.ms,
        engine: spec.pdfFrom.split(" ")[0]
      });
    }
  } else {
    pdf = outputs.get(`${job}.pdf`) ?? null;
  }
  const synctexBytes = stale ? null : outputs.get(`${job}.synctex.gz`) ?? null;
  const synctex = synctexBytes ? await parseSynctex(synctexBytes) : null;

  // The labels this compile produced, for the documents that point in. A
  // failed run's aux is partial, so it replaces nothing; an unchanged file is
  // not rewritten, so the project lane does not carry a rewrite whose only
  // difference is a date. It is touched, though: xrefFresh() calls it current
  // only when it is newer than this document's source, and left at its old
  // time after an edit that moved no label, it stayed "stale" -- and every
  // compile of its reader compiled this document again first, and said the
  // build had failed. A touch changes no blob, so no commit carries it.
  if (targets.length) {
    const aux = outputs.get(`${job}.aux`);
    const labels = aux ? labelsFromAux(new TextDecoder().decode(aux)) : new Map();
    if (labels.size) {
      for (const target of targets) {
        const text = xrefFile(labels, target.prefix, `Generated from ${job}.aux by the compile chain`);
        const bytes = new TextEncoder().encode(text);
        const current = outputs.get(target.file);
        if (current && new TextDecoder().decode(current) === text) {
          await rc(run, `touch -c ${quote(`${MOUNTPOINT}/${PROJECT_DIR}/${target.file}`)}`);
          continue;
        }
        await write(run, emulator, { path: target.file, bytes });
        xrefs.push({ file: target.file, from: job, labels: labels.size });
        onStep({
          type: "xref", file: target.file, from: job, reader: target.reader,
          labels: labels.size
        });
      }
    }
  }

  // A program the document ran through shell escape may not be on the
  // machine, and the log cannot say so: it records only that the shell ran
  // the line. Asked after a compile that failed, and only of those programs
  // (shellPrograms() in files.js); a compile that worked needs no reason.
  const ran = [...new Set(log.shell
    .filter((entry) => entry.program && (entry.status === "executed" || entry.status === "allowed"))
    .map((entry) => entry.program))];
  const programs = ran.length && (log.errors.length || !(pdf || dvi)) ? await shellPrograms(run, emulator, ran) : [];

  // What this compile left, digested for the next one to compare
  // (upToDate()): only when it ended with nothing owed and wrote its PDF
  // with no error, and its passes were long enough for a skip to be worth a
  // digest after every compile and before the next. Not with cross-document
  // pointers, whose freshness is their xref files' times, nor for a DVI,
  // whose PDF the converter wrote after the passes. A digest that cannot be
  // taken is none: the next compile runs.
  let digest = null;
  let digestMs = null;
  const passMs = passes.reduce((sum, p) => sum + p.ms, 0);
  if (digestAfterMs !== null && passMs >= digestAfterMs && fixed && pdf && !log.errors.length &&
      spec.writes !== "dvi" && !targets.length && !dependencies.length) {
    const digestStarted = Date.now();
    try {
      digest = await projectDigest(run, { timeoutMs });
    } catch (err) {
      if (err.cancelled) throw err;
    }
    digestMs = Date.now() - digestStarted;
  }

  const totalMs = Date.now() - started;
  onStep({ type: "done", totalMs, pages: log.pages, errors: log.errors.length });

  return {
    job,
    compiler,
    passes,
    bibtex,
    convert,
    installs,
    xrefs,
    log,
    logText,
    pdf,
    dvi,
    synctex,
    tools,
    stale,
    converged: settled(log),
    stopped,
    format: formatOutcome,
    programs,
    digest,
    digestMs,
    totalMs
  };
}

/** Whether an exit code is a signal's: 128 and its number, 139 a segmentation fault. */
const crashed = (code) => code > 128;

/**
 * Passes shorter than this are not digested (compile()'s `digestAfterMs`,
 * the page's default). A digest reads every project file, once after the
 * compile and once before the next, and a document whose passes take
 * seconds would pay that on every compile an edit causes, to save seconds
 * on the rare one with nothing changed.
 */
export const DIGEST_AFTER_MS = 30000;

/**
 * A pass longer than this that ended with an error ends the compile there,
 * though its citations may have a pass to come: a thesis pass is minutes on
 * the machine, and the error is what the reader is waiting for.
 */
export const ERROR_PASS_MS = 60 * 1000;

/** A count and its word: "1 file", "2 files". */
export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * How many times a compile ran TeX, and why that many, for the status bar
 * and its tooltip. Every engine runs TeX until another run would print the
 * same, so a recompile after an edit is usually one run: the files the last
 * compile left (.aux, .toc, .bbl) are already right. Shown as "1 pass" with
 * nothing said, it read as a setting of one pass. And the tab's and GitHub's
 * compiles were shown as one row named "pass 1" whatever they ran: BusyTeX
 * counts its engine runs (`runs`, and those left out as repeats, `skipped`),
 * and latexmk says its own (latexmkRuns() in actions.js).
 *
 * @returns {{label: string, why: string}}
 */
export function passSummary(result) {
  const scratch = " Clean compiles from scratch.";
  if (result.upToDate) {
    return { label: "up to date", why: "Nothing changed since the last compile: its PDF is shown, and no pass ran." + scratch };
  }
  const first = (result.passes || [])[0] || {};
  if (result.backend === "busytex" || result.backend === "github") {
    const runs = Number.isInteger(first.runs) ? first.runs : null;
    const who = result.backend === "busytex" ? "BusyTeX, in this tab," : "latexmk, on GitHub,";
    if (runs === null) {
      return { label: result.backend === "busytex" ? "compiled in the tab" : "built on GitHub",
        why: `${who[0].toUpperCase()}${who.slice(1, -1)} runs TeX as many times as the document needs.` };
    }
    if (runs === 0) {
      return { label: "no TeX run", why: `${who.slice(0, -1)} found nothing changed since the last build, so TeX did not run.` };
    }
    const skipped = Number.isInteger(first.skipped) && first.skipped > 0
      ? ` It left out ${plural(first.skipped, "run")} that would have repeated the one before.` : "";
    const enough = runs === 1 ? " One was enough: the files the last compile left were already right." : "";
    return { label: plural(runs, "TeX run"),
      why: `${who[0].toUpperCase()}${who.slice(1)} runs TeX until another run would print the same.${enough}${skipped}${runs === 1 ? scratch : ""}` };
  }
  const n = (result.passes || []).length;
  const label = plural(n, "pass", "passes");
  switch (result.stopped) {
    case "settled":
      return { label, why: n === 1
        ? "One pass was enough: the files the last compile left (.aux, .toc, .bbl) were already right, so another would print the same PDF." + scratch
        : `Stopped after ${label}: the last one changed nothing another pass would read.` };
    case "unresolved":
      return { label, why: `Stopped after ${label}: what is still undefined (a \\ref to a label that does not exist, a key the .bib lacks) no further pass can resolve.` };
    case "error":
      return { label, why: `Stopped after ${label} at the errors: another pass would print them again.` };
    case "ceiling":
      return { label, why: `Stopped at the most passes a compile runs (${n}); compile again if references still look out of date.` };
    default:
      return { label, why: "" };
  }
}

/** The TeX tree's package databases: an install moves them, and what a compile finds. */
const DIGEST_TREE = [TL_LOCAL_DB, "/usr/share/texmf-dist/ls-R"];

/**
 * The TeX tree as those databases say it is, for the tab's engine, which
 * takes from it what its packs lack (busytex.js `keep.stamp`); null when the
 * guest could not say.
 */
export async function treeStamp(run) {
  const { ok, output } = await rc(run,
    `echo "tree:$(stat -c '%s-%Y' ${DIGEST_TREE.map((path) => quote(`${MOUNTPOINT}${path}`)).join(" ")} 2>&1 | tr '\\n' ' ')"`);
  const match = String(output).match(/tree:(\d+-\d+ \d+-\d+)/);
  return ok && match ? match[1] : null;
}

/**
 * The digest a compile's outputs are known by (upToDate()): every project
 * file by content, a .git directory left out (a clone's history is not the
 * document's), and the TeX tree's package databases by size and time. By
 * content, not time: a same-size edit saved in the second the compile ended
 * has the same whole-second time, and a digest that missed it would show
 * the stale PDF as current. One command; null when the guest could not say.
 */
export async function projectDigest(run, { timeoutMs } = {}) {
  const tree = DIGEST_TREE.map((path) => quote(`${MOUNTPOINT}${path}`)).join(" ");
  const { output } = await rc(run,
    `echo "fdb:$(cd ${quote(`${MOUNTPOINT}/${PROJECT_DIR}`)} && ` +
    `{ find . -name .git -prune -o -type f -exec md5sum {} + | sort; stat -c '%s %Y %n' ${tree}; } 2>&1 | md5sum)"`,
    timeoutMs);
  const match = String(output).match(/fdb:([0-9a-f]{32})/);
  return match ? match[1] : null;
}

/**
 * The result of the compile that left `digest` (its `digest`), when the
 * project and the TeX tree still match it: that compile's PDF, synctex and
 * log, read off the disk, and no pass. null when anything changed, or the
 * PDF or log is not there; nothing on the disk is touched either way.
 *
 * @returns {Promise<Object|null>} compile()'s result, with `upToDate: true`
 */
export async function upToDate(run, emulator, { job = "main", compiler = DEFAULT_COMPILER, digest = null } = {}) {
  const spec = compilerSpec(compiler);
  checkJob(job);
  if (!digest || spec.writes === "dvi") return null;
  const started = Date.now();
  let now = null;
  try {
    now = await projectDigest(run);
  } catch (err) {
    if (err.cancelled) throw err;
  }
  if (now !== digest) return null;
  const outputs = await readMany(run, emulator, [`${job}.pdf`, `${job}.synctex.gz`, `${job}.log`]);
  const pdf = outputs.get(`${job}.pdf`) ?? null;
  const logBytes = outputs.get(`${job}.log`) ?? null;
  if (!pdf || !logBytes) return null;
  const logText = new TextDecoder().decode(logBytes);
  const log = parseLog(logText);
  const synctexBytes = outputs.get(`${job}.synctex.gz`) ?? null;
  return {
    job,
    compiler,
    passes: [],
    bibtex: null,
    convert: null,
    installs: [],
    xrefs: [],
    log,
    logText,
    pdf,
    dvi: null,
    synctex: synctexBytes ? await parseSynctex(synctexBytes) : null,
    tools: [],
    stale: false,
    converged: settled(log),
    format: { used: false, rejected: false },
    programs: [],
    digest,
    digestMs: null,
    upToDate: true,
    totalMs: Date.now() - started
  };
}

/**
 * Whether the log says another pass could change anything.
 *
 * Undefined citations and references clear once bibtex and the aux file have
 * had their turn, and the rerun warnings cover the rest -- a table of contents
 * or a changed label asks for another pass in exactly these words. With
 * `citationsFinal` the citations are known not to clear (their tool is not
 * on the machine), so they stop counting as a reason to go round again.
 */
function settled(log, { citationsFinal = false } = {}) {
  return log.errors.length === 0 &&
         (citationsFinal || log.citations.length === 0) &&
         log.references.length === 0 &&
         !asksRerun(log);
}

/** Whether LaTeX itself asked for another pass ("Label(s) may have changed"). */
function asksRerun(log) {
  return log.warnings.some((w) => w.kind === "rerun");
}

/** Whether a pass left references, or citations that can still come, undefined. */
function unresolved(log, { citationsFinal = false } = {}) {
  return log.references.length > 0 || (!citationsFinal && log.citations.length > 0);
}

/** The tool inputs pass 1 writes, which prepare() clears before it. */
const TOOL_INPUTS = ["bcf", "idx", "glo", "acn", "nlo"];

/**
 * Files a pass writes for the next one to typeset that LaTeX never warns
 * about when they change: the table of contents, the lists of figures,
 * tables, algorithms and listings, and beamer's navigation. The .aux is not
 * one of them -- LaTeX compares its labels itself ("Label(s) may have
 * changed") -- nor hyperref's .out, which rerunfilecheck reports. A
 * document's first compile printed an empty table of contents, and every
 * later one the previous compile's.
 */
const READ_BACK = ["toc", "lof", "lot", "loa", "lol", "nav", "snm"];

/** How much of a read-back file's digest is compared: prepare() reads it off the console. */
const READ_BACK_DIGEST = 12;

/** The read-back files among a toolState() answer, ext -> digest prefix. */
function readBackOf(digests) {
  const found = new Map();
  for (const ext of READ_BACK) {
    if (digests.has(ext)) found.set(ext, digests.get(ext).slice(0, READ_BACK_DIGEST));
  }
  return found;
}

/**
 * The read-back files a pass rewrote with other bytes than it read. One that
 * appeared counts; one that went away does not -- LaTeX deletes none, and a
 * file nothing writes any more is one nothing reads.
 */
function movedReadBack(read, written) {
  return [...written.keys()].filter((ext) => read.get(ext) !== written.get(ext));
}

/**
 * What each input's tool writes for the next pass to read. prepare() leaves
 * these alone, so the previous compile's copies are what pass 1 typeset.
 */
const TOOL_OUTPUTS = { bcf: "bbl", idx: "ind", glo: "gls", acn: "acr", nlo: "nls" };

/**
 * Before pass 1: clear the tool inputs, and read the artifact's signature.
 *
 * A stale .idx from a document that no longer says \makeindex would run
 * makeindex forever, and a stale .bcf would ask for biber on behalf of a
 * document that moved to natbib; removing them means what exists after pass 1
 * is pass 1's (they are build outputs, regenerated by the pass that needs
 * them). One console command for all three jobs. The signature -- size and
 * nanosecond mtime, from the guest's busybox stat -- is null when the
 * artifact is absent or the answer cannot be read; null never counts as
 * stale, so a guest that cannot say keeps the old behaviour. The .aux's
 * digest is the one pass 1 reads, for the fixed-point test after it; null
 * when there is none, which never settles a compile. md5sum's stderr is
 * redirected ahead of its input, so the missing .aux of a first compile
 * prints nothing (redirections apply left to right). The read-back files
 * pass 1 reads (READ_BACK) answer `rb:<ext>:<digest prefix>`, a line each
 * for those there: twelve hex digits, so seven of them still fit the
 * console's tail beside the rest.
 *
 * @returns {Promise<{signature: string|null, aux: string|null, readBack: Map<string, string>}>}
 */
async function prepare(run, job, artifact) {
  const project = `${MOUNTPOINT}/${PROJECT_DIR}`;
  const { output } = await rc(
    run,
    `cd ${quote(project)} && j=${quote(job)} && for e in ${TOOL_INPUTS.join(" ")}; do rm -f "$j.$e"; done; ` +
    `echo "sig:$(stat -c '%s %y' ${quote(artifact)} 2>/dev/null)"; echo "aux:$(2>/dev/null md5sum<"$j.aux")"; ` +
    `for e in ${READ_BACK.join(" ")}; do [ -f "$j.$e" ] && echo "rb:$e:$(md5sum<"$j.$e" | cut -c1-${READ_BACK_DIGEST})"; done; :`
  );
  const aux = String(output).match(/aux:([0-9a-f]{32})/);
  const readBack = new Map();
  const digest = new RegExp(`(?:^|\\n)rb:([a-z]+):([0-9a-f]{${READ_BACK_DIGEST}})\\s*(?=\\n|$)`, "g");
  for (const [, ext, hex] of String(output).matchAll(digest)) {
    if (READ_BACK.includes(ext)) readBack.set(ext, hex);
  }
  return { signature: signatureIn(output), aux: aux ? aux[1] : null, readBack };
}

/** Whether the artifact was written since prepare() looked (unknown counts as yes). */
async function written(run, artifact, before) {
  if (!before) return true;
  const { output } = await rc(
    run, `echo "sig:$(stat -c '%s %y' ${quote(`${MOUNTPOINT}/${PROJECT_DIR}/${artifact}`)} 2>/dev/null)"`
  );
  const after = signatureIn(output);
  return !after || after !== before;
}

/**
 * The signature a `sig:` line carries. The echoed command holds `sig:$(stat`,
 * which the pattern cannot match, so only the shell's answer is read.
 */
function signatureIn(output) {
  const match = String(output).match(/sig:(\d+ \S+ \S+ \S+)/);
  return match ? match[1] : null;
}

/**
 * Run the between-passes tools pass 1 asked for. Returns what ran, whether
 * a pass is owed for it, the digests of the inputs and outputs afterwards,
 * and whether the citations are final -- true when the document needs biber
 * and the machine has none, which no number of passes changes.
 *
 * A pass is owed only when a tool's output moved. pass 1 already typeset
 * the .ind (.gls, .bbl ...) the previous compile left, so a makeindex that
 * writes the same bytes again changes nothing on the page, and owing a pass
 * for it cost every compile of an indexed document a whole extra pass --
 * the same test latexmk makes. An output without a digest afterwards counts
 * as moved, so a guest that cannot say keeps the old behaviour. The digests
 * come from toolState(), through the share: read off the console instead,
 * the ones taken before a tool ran were pushed out of its 400-character tail
 * by the tool's own output, every output counted as moved, and the pass was
 * owed anyway.
 *
 * A rerun (`only`, the inputs a later pass moved) is handed what pass 1
 * learned: the glossaries the document declares, and `before`, the digests
 * the last run of the tools left.
 *
 * bibtex is one of these tools (`bibtex`, pass 1 only), run once the first
 * pass has recorded which citations the document uses, and judged like the
 * rest: each .bbl is compared with the one pass 1 typeset. It runs once for
 * the job's .aux and once for every other .aux that names its own \bibdata --
 * the ones the job's .aux nests (chapterbib) and those beside it (multibib).
 * bibtex reads one .aux per invocation, so running only the main one left
 * their citations undefined (the multibib template in texs/overleaf did).
 * It used to run apart, before the digests, and owe nothing of its own -- so
 * an edit to the .bib (an author's name, a title) after a clean pass 1
 * stopped the compile there, with the previous bibliography in the PDF. Its
 * exit code 1 is only warnings; code 2 means the .bib or a key is genuinely
 * wrong, which the next pass reports as undefined citations. It reports
 * apart too (`bibtex` in the result, a "bibtex" step), as it always has; the
 * result's `runs` names each .aux when there is more than the job's.
 *
 * biber is not in the TeX image (its Alpine package drags a Perl XS stack
 * the image does not carry, and rebuilding the image would change its
 * identity and refuse every branch built on the old one). When the caller
 * passes a biber runner (src/tex/biber.js), the .bcf and the project's .bib
 * files go to BusyTeX's biber WASM in the page, and its .bbl comes back for
 * the next pass: the machine keeps the passes and the bibliography resolves
 * without installing anything or moving the image. A machine without a
 * runner, or a fallback that fails, still finds the missing tool by running
 * it (exit 127) and names it with what the machine has of it, like any other
 * (`tool-missing`, with shellPrograms()'s answer), rather than leaving
 * undefined citations or a bare exit code. The image has no makeglossaries
 * command either.
 */
async function runTools(run, emulator, job, { timeoutMs, onStep, only = null, glossaries = null, before = null, bibtex = false, biber = null }) {
  // What is there before any tool runs: pass 1's inputs, and the outputs
  // pass 1 typeset -- the previous compile's -- to compare afterwards. And
  // the .aux and the read-back files pass 1 wrote, which no tool reads but
  // the pass loop compares (`aux`, `readBack` in the answer), in the same
  // question.
  const state = only ? null : await toolState(run, emulator, job,
    [...TOOL_INPUTS, ...Object.values(TOOL_OUTPUTS), "aux", ...READ_BACK]);
  const declared = glossaries ?? state.glossaries;
  // A document's .aux names its glossaries' files; without one, the main
  // glossary and the acronyms under their default names.
  const glossaryFiles = declared.length ? declared : DEFAULT_GLOSSARIES;
  const input = (ext) => (only ? only.has(ext) : state.digests.has(ext));
  const previous = before ?? state.digests;
  // What the tools that ran read -- what a later pass is compared on -- and
  // what they wrote, which decides whether this pass is owed one.
  const reads = [];
  const writes = [];

  const tools = [];
  let citationsFinal = false;
  // A tool the shell cannot find exits 127: it is missing, and nothing it
  // would have read or written counts. Which tools are is asked of the
  // machine afterwards, all in one question (shellPrograms()), so a missing
  // tool is named with its reason -- no command, a TeX Live script never
  // linked as one, an interpreter the machine lacks -- and a present one
  // costs nothing. Only biber used to be asked about, before it ran.
  const missing = [];
  const tool = async (name, command, toolReads, toolWrites) => {
    const started = Date.now();
    const result = await inside(run, `cd ${PROJECT_IN_CHROOT} && ${command}`, { timeoutMs });
    if (result.code === 127) {
      const record = { tool: name, ran: false, missing: true, code: 127, ms: Date.now() - started, program: command.split(" ")[0] };
      tools.push(record);
      missing.push(record);
      return false;
    }
    reads.push(...toolReads);
    writes.push(...toolWrites);
    const record = { tool: name, ran: true, code: result.code, ms: Date.now() - started };
    tools.push(record);
    onStep({ type: "tool", ...record });
    return true;
  };

  // The machine has no biber. The page can run BusyTeX's in a worker: the
  // .bcf and every .bib file go across as bytes, its .bbl comes back through
  // write(), and the next pass reads it as it would any tool's output.
  const browserBiber = async () => {
    const started = Date.now();
    onStep({ type: "biber-browser", job });
    try {
      const names = (await list(run, emulator)).filter((name) => /\.bib$/i.test(name));
      const found = await readMany(run, emulator, [`${job}.bcf`, ...names]);
      const bcf = found.get(`${job}.bcf`);
      if (!bcf) throw new Error(`${job}.bcf is not on the disk`);
      const files = names
        .map((path) => ({ path, contents: found.get(path) }))
        .filter((file) => file.contents);
      const result = await biber.run({ job, bcf, files });
      const bbl = result.bbl instanceof Uint8Array ? result.bbl
        : typeof result.bbl === "string" ? new TextEncoder().encode(result.bbl)
        : new Uint8Array(result.bbl);
      await write(run, emulator, { path: `${job}.bbl`, bytes: bbl });
      reads.push("bcf");
      writes.push("bbl");
      const record = { tool: "biber", ran: true, code: 0, ms: Date.now() - started, browser: true };
      tools.push(record);
      onStep({ type: "tool", ...record });
      return record;
    } catch (err) {
      if (err.cancelled) throw err;
      onStep({ type: "biber-browser-failed", job, message: err.message, output: err.output || "" });
      return null;
    }
  };

  let bib = null;
  // What bibtex wrote beyond the job's .bbl: each secondary .bbl has its own
  // name, so it cannot ride `writes` (whose keys are extensions) to the
  // digest question; `key` is what the answer is compared under.
  const bibOutputs = [];
  const bibScan = bibtex && !only ? await bibliographyAuxes(run, emulator, job) : null;
  if (bibScan && bibScan.cited) {
    const auxes = bibScan.auxes;
    let total = 0;
    let code = 0;
    const runs = [];
    for (const aux of auxes) {
      const key = aux.name === job ? "bbl" : `bbl:${aux.name}`;
      // The .bbl pass 1 typeset. The job's is in `state`; a secondary one was
      // digested by bibliographyAuxes() before any bibtex ran.
      if (key !== "bbl" && aux.before) previous.set(key, aux.before);
      // pdfTeX writes high bytes in .aux as ^^xx caret escapes (e.g. s^^c3^^bcnkel
      // for "sünkel"). BibTeX reads them literally and misses the key; decode
      // back to UTF-8 bytes before BibTeX sees the file. Only an .aux the scan
      // found an escape in (`caret`): read for every bibtex run, a compile
      // with citations paid a guest round trip for each .aux, nearly always
      // to find nothing.
      if (aux.caret) {
        try {
          const auxFile = `${aux.name}.aux`;
          const bytes = (await readMany(run, emulator, [auxFile])).get(auxFile);
          if (bytes) {
            const decoded = decodeCaretEscapes(bytes);
            if (decoded) await write(run, emulator, { path: auxFile, bytes: decoded });
          }
        } catch (err) {
          // Best effort: bibtex runs on the .aux as it is. A Stop is a Stop.
          if (err.cancelled) throw err;
        }
      }
      const started = Date.now();
      const result = await inside(run, `cd ${PROJECT_IN_CHROOT} && ${BIBTEX} ${quote(aux.name)}`, { timeoutMs });
      const ms = Date.now() - started;
      total += ms;
      code = Math.max(code, result.code);
      runs.push({ name: aux.name, code: result.code, ms });
      onStep({ type: "bibtex", name: aux.name, code: result.code, ms });
      // What it wrote decides the pass; what it read is the .aux, which every
      // pass rewrites, so it is not one of the inputs a later pass reruns on.
      if (key === "bbl") writes.push("bbl");
      else bibOutputs.push({ key, name: aux.name });
    }
    bib = { ran: true, code, ms: total, runs };
  }

  // Without biber -- on the machine or in the page -- the citations stay as
  // they are: no later pass changes them. The 127 record is replaced by the
  // browser's when the fallback works, so the report and the missing-tool
  // question name the run that happened, not the absence it papered over.
  if (input("bcf")) {
    if (!await tool("biber", `biber ${quote(job)}`, ["bcf"], ["bbl"])) {
      const absent = tools[tools.length - 1];
      const done = biber ? await browserBiber() : null;
      if (done) {
        if (absent && absent.missing) {
          const at = tools.indexOf(absent);
          if (at >= 0) tools.splice(at, 1);
          const why = missing.indexOf(absent);
          if (why >= 0) missing.splice(why, 1);
        }
      } else citationsFinal = true;
    }
  }
  if (input("idx")) await tool("makeindex", `makeindex ${quote(`${job}.idx`)}`, ["idx"], ["ind"]);
  const ownGlossaries = glossaryFiles.filter((g) => input(g.reads));
  if (ownGlossaries.length) {
    await tool("makeglossaries", `makeglossaries ${quote(job)}`,
               ownGlossaries.map((g) => g.reads), ownGlossaries.map((g) => g.writes));
  }
  if (input("nlo")) {
    await tool("nomencl", `makeindex ${quote(`${job}.nlo`)} -s nomencl.ist -o ${quote(`${job}.nls`)}`, ["nlo"], ["nls"]);
  }
  if (missing.length) {
    const found = new Map((await shellPrograms(run, emulator, [...new Set(missing.map((m) => m.program))]))
      .map((entry) => [entry.program, entry]));
    for (const record of missing) {
      onStep({ type: "tool-missing", tool: record.tool, program: record.program, found: found.get(record.program) || null });
    }
  }

  let digests = new Map();
  let changed = false;
  const outputs = [...new Set(writes)];
  if (outputs.length || bibOutputs.length) {
    if (outputs.length) {
      digests = (await toolState(run, emulator, job, [...new Set([...reads, ...outputs])])).digests;
    }
    for (const entry of bibOutputs) {
      const { digests: extra } = await toolState(run, emulator, entry.name, ["bbl"]);
      digests.set(entry.key, extra.get("bbl") ?? null);
    }
    const moved = [
      ...outputs.filter((ext) => !digests.get(ext) || digests.get(ext) !== previous.get(ext)),
      ...bibOutputs
        .filter(({ key }) => !digests.get(key) || digests.get(key) !== previous.get(key))
        .map(({ key }) => key)
    ];
    changed = moved.length > 0;
    if (!changed) {
      const ran = [...(bib ? ["bibtex"] : []), ...tools.filter((t) => t.ran).map((t) => t.tool)];
      onStep({ type: "tool-unchanged", tools: ran, outputs: [...new Set([...outputs, ...bibOutputs.map(({ key }) => key)])] });
    }
  }
  return {
    tools, bibtex: bib, citationsFinal, inputs: [...new Set(reads)], digests, changed, glossaries: declared,
    aux: state ? state.digests.get("aux") ?? null : undefined,
    readBack: state ? readBackOf(state.digests) : null
  };
}

/** The glossaries' files when the .aux names none: the main glossary and the acronyms. */
const DEFAULT_GLOSSARIES = [{ reads: "glo", writes: "gls" }, { reads: "acn", writes: "acr" }];

/**
 * The tools' files as the guest has them: the content digest of each of the
 * job's files with the given extensions, and the glossaries its .aux
 * declares -- `\@newglossary{name}{log}{read by TeX}{written by TeX}`, so
 * the symbols option's .slo/.sls and a document's own \newglossary are run
 * and compared like the main glossary, which they were not. A file that is
 * not there has no digest. One command outside the chroot, answered through
 * the share (scriptOutput()): ten digests and a glossary or two already
 * overran the console's 400-character tail.
 *
 * @returns {Promise<{digests: Map<string, string>, glossaries: Array<{reads: string, writes: string}>}>}
 */
async function toolState(run, emulator, job, exts) {
  const text = await scriptOutput(run, emulator, TOOL_STATE, [`${MOUNTPOINT}/${PROJECT_DIR}`, job, ...exts]);
  const digests = new Map();
  const glossaries = [];
  for (const line of text.split(/\r?\n/)) {
    const digest = line.match(/^md5:([A-Za-z0-9]+):([0-9a-f]{32})$/);
    if (digest) { digests.set(digest[1], digest[2]); continue; }
    const glossary = line.match(/^glossary:([A-Za-z0-9]+):([A-Za-z0-9]+)$/);
    if (glossary && !glossaries.some((g) => g.reads === glossary[2])) {
      glossaries.push({ reads: glossary[2], writes: glossary[1] });
    }
  }
  return { digests, glossaries };
}

/** toolState()'s script: run with the project directory, the job, and the extensions. */
const TOOL_STATE = [
  'cd "$1" || exit 0',
  "j=$2; shift 2",
  "g=$(sed -n 's/^\\\\@newglossary{[^}]*}{[^}]*}{\\([A-Za-z0-9]*\\)}{\\([A-Za-z0-9]*\\)}.*/\\1:\\2/p' \"$j.aux\" 2>/dev/null)",
  'for x in $g; do echo "glossary:$x"; done',
  'for e in "$@" $(for x in $g; do echo "${x%%:*} ${x#*:}"; done); do',
  '  [ -f "$j.$e" ] && echo "md5:$e:$(md5sum < "$j.$e" | cut -c1-32)"',
  "done",
  ""
].join("\n");

/**
 * bibliographyAuxes()'s script: run with the project directory and the job.
 * It prints `cite:<name>` for every .aux that records a citation, one
 * `bib:<name>` line per .aux bibtex must read, the digest of any .bbl
 * already beside it, before this compile's bibtex runs, and `caret:<name>`
 * for one holding a high byte as pdfTeX's ^^xx escape (bibtex8.js). A line
 * at a time, so a name with spaces or a subdirectory stays whole.
 */
export const BIB_AUXES = [
  'cd "$1" || exit 0',
  "j=$2",
  `{ printf 'aux:%s\\n' "$j.aux"; for f in *.aux; do [ -f "$f" ] && [ "$f" != "$j.aux" ] && printf 'root:%s\\n' "$f"; done; ` +
  `sed -n 's|^\\\\@input{\\(.*\\)}$|\\1|p' "$j.aux" 2>/dev/null | while IFS= read -r f; do printf 'aux:%s\\n' "$f"; done; } | ` +
  'while IFS= read -r line; do',
  '  src=${line%%:*}; f=${line#*:}',
  '  [ -f "$f" ] || continue',
  '  if [ "$src" = root ] && { [ -f "${f%.aux}.tex" ] || [ -f "${f%.aux}.ltx" ]; }; then continue; fi',
  '  b=${f%.aux}',
  `  grep -q '^\\\\citation' "$f" && echo "cite:$b"`,
  `  grep -q '^\\\\bibdata' "$f" || continue`,
  '  echo "bib:$b"',
  '  [ -f "$b.bbl" ] && echo "bbl:$b:$(md5sum < "$b.bbl" | cut -c1-32)"',
  `  grep -q '\\^\\^[89a-f][0-9a-f]' "$f" && echo "caret:$b"`,
  "done | awk '!seen[$0]++'",
  ""
].join("\n");

/**
 * Whether an xref file is current: written after the document source whose
 * labels it carries. Compiled bytes can lag their source -- TeX's own habit --
 * so the test is by time of writing, and a document never compiled has no file
 * at all, which is the stalest state there is. And written from that document:
 * its first line names the .aux it came from (xrefFile()), and a file another
 * document wrote under the same name -- the supplement's xref-main.tex from a
 * project's own main.tex, before the probe resolved by the labels it asks
 * for -- is newer than the main text's source and still the wrong numbers.
 */
async function xrefFresh(run, dep) {
  const project = `${MOUNTPOINT}/${PROJECT_DIR}`;
  const { ok } = await rc(
    run,
    `find ${quote(project)} -maxdepth 1 -name ${quote(dep.file)}` +
    ` -newer ${quote(`${project}/${dep.job}.tex`)} | grep -q . && ` +
    `head -n 1 ${quote(`${project}/${dep.file}`)} | grep -qF ${quote(`Generated from ${dep.job}.aux `)}`
  );
  return ok;
}

/**
 * The .aux files bibtex has to run on, the .bbl each already has, and whether
 * any of them recorded a citation.
 *
 * Three sources, each filtered to the auxes that carry their own `\bibdata`:
 * the job's .aux; the auxes it nests through `\@input` (chapterbib's per-
 * chapter auxes); and the root `*.aux` files, which is how multibib names the
 * auxes its `\newcites` prefixes write -- its main .aux does not name them at
 * all, so the `\@input` scan alone found nothing and the sample's two
 * secondary bibliographies stayed undefined. A root aux whose `<name>.tex`
 * or `<name>.ltx` exists is another document of the project, not this
 * compile's, and is left alone; a nested aux with only `\citation` lines (an
 * `\include` chapter under one global bibliography) is reported as a
 * citation but is not one to run bibtex on: its entries belong to the main
 * .bib and the main run reads
 * them. Names travel whole, spaces and subdirectories included, because the
 * loop reads lines rather than splitting words. The digest of a .bbl that
 * exists is read before any bibtex runs, so a secondary .bbl that comes back
 * byte for byte owes no pass (the job's rides toolState()).
 *
 * `cited` is whether any aux recorded a `\citation`; a document with none
 * keeps the old behaviour, in which bibtex does not run at all. A citation
 * whose \bibdata the scan cannot read falls back to the job's .aux, as the
 * old chain always ran it.
 *
 * `caret` marks an .aux holding a high byte as a ^^xx escape, which bibtex
 * cannot match against the .bib's UTF-8 key until it is decoded.
 *
 * @returns {Promise<{cited: boolean, auxes: Array<{name: string, before: string|null, caret: boolean}>}>}
 */
async function bibliographyAuxes(run, emulator, job) {
  const text = await scriptOutput(run, emulator, BIB_AUXES, [`${MOUNTPOINT}/${PROJECT_DIR}`, job]);
  const found = new Map();
  const digests = new Map();
  const escaped = new Set();
  let cited = false;
  for (const line of String(text).split(/\r?\n/)) {
    const cite = line.match(/^cite:(.+)$/);
    if (cite) { cited = true; continue; }
    const aux = line.match(/^bib:(.+)$/);
    if (aux) {
      if (!found.has(aux[1])) found.set(aux[1], { name: aux[1], before: null, caret: false });
      continue;
    }
    const bbl = line.match(/^bbl:(.+):([0-9a-f]{32})$/);
    if (bbl) { digests.set(bbl[1], bbl[2]); continue; }
    const caret = line.match(/^caret:(.+)$/);
    if (caret) escaped.add(caret[1]);
  }
  for (const [name, digest] of digests) {
    if (found.has(name)) found.get(name).before = digest;
  }
  for (const name of escaped) {
    if (found.has(name)) found.get(name).caret = true;
  }
  // A citation with no readable \bibdata keeps the old answer -- the job's
  // .aux -- rather than treating the bibliography as absent.
  const auxes = found.size ? [...found.values()] : cited ? [{ name: job, before: null, caret: escaped.has(job) }] : [];
  return { cited, auxes };
}
