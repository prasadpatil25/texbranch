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
// document's own labels are written out for the readers that name it. None
// of that runs when no source in the project mentions xref, which is every
// single-document project.

import { MOUNTPOINT, rc } from "../guest/fs.js";
import { inside } from "../guest/alpine.js";
import { parse as parseLog } from "./log.js";
import { parseBytes as parseSynctex } from "./synctex.js";
import { read, maybeRead, list, write, quote, PROJECT_DIR, PROJECT_IN_CHROOT } from "./files.js";
import { labelsFromAux, xrefFile, targets as xrefTargets, dependencies as xrefDependencies } from "./xref.js";
import { checkJob, compilerSpec, BIBTEX, DEFAULT_COMPILER } from "./profile.js";
import { planInstall, texImports, texFonts } from "./packages.js";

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
 *   pdf: Uint8Array|null,
 *   dvi: Uint8Array|null,
 *   synctex: Object|null,
 *   converged: boolean,
 *   totalMs: number
 * }>}
 */
export async function compile(run, emulator, {
  job = "main", compiler = DEFAULT_COMPILER, maxPasses = 4, wantBibtex = true,
  onStep = () => {}, timeoutMs = 900000, autoInstall = null, buildDependencies = true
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
  // The job name is quoted: it is the user's, spaces and dots included.
  const runPass = () => inside(
    run, `cd ${PROJECT_IN_CHROOT} && ${spec.command} ${quote(`${job}.tex`)} > /dev/null`, { timeoutMs }
  );
  const readLog = async () => parseLog(
    new TextDecoder().decode(await read(run, emulator, { path: `${job}.log` }))
  );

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

  // The imports the document declares, and the font families it names, before
  // the first pass: a head start, not the authority. What the document pulls
  // in transitively is only visible to pdflatex, and the log loop below is
  // what sees it. Fonts matter most under LuaLaTeX and XeLaTeX: a family that
  // is not on the disk makes the engine rebuild its font database mid-pass
  // looking for it, and pays that again if the install only lands afterwards.
  if (autoInstall) {
    const source = await maybeRead(run, emulator, { path: `${job}.tex` });
    if (source) {
      const text = new TextDecoder().decode(source);
      const plan = planInstall({
        map: autoInstall.map, imports: texImports(text), fonts: texFonts(text),
        installable: autoInstall.installable
      });
      if (plan.packages.length) await install(plan, 0);
    }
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
      for (const file of await list(run, emulator)) {
        if (file.includes("/") || !/\.tex$/i.test(file) || file.startsWith("xref-")) continue;
        const bytes = await maybeRead(run, emulator, { path: file });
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
  if (buildDependencies) {
    for (const dep of xrefDependencies(await projectSources(), job)) {
      if (await xrefFresh(run, dep)) continue;
      onStep({ type: "xref-build", job: dep.job, file: dep.file });
      // A dependency that will not build is not a reason to refuse the
      // document the user asked for: its pointers print ?? and the events
      // say why.
      try {
        await compile(run, emulator, {
          job: dep.job, compiler, maxPasses, wantBibtex, timeoutMs, autoInstall,
          buildDependencies: false,
          onStep: (event) => onStep({ ...event, dependency: dep.job })
        });
      } catch (err) {
        onStep({ type: "xref-failed", job: dep.job, file: dep.file, message: err.message });
        continue;
      }
      if (!await xrefFresh(run, dep)) onStep({ type: "xref-failed", job: dep.job, file: dep.file });
    }
  }

  const xrefs = [];
  let log = null;
  let bibtex = null;

  for (let pass = 1; pass <= maxPasses; pass++) {
    const passStarted = Date.now();
    let result = await runPass();
    if (result.code === 127) {
      throw new Error(
        `${engine} is not installed on this machine. ${result.output.trim()}`
      );
    }
    log = await readLog();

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

    const ms = Date.now() - passStarted;
    passes.push({ pass, ms, code: result.code, attempts: attempts + 1 });
    onStep({
      type: "pass", pass, ms, code: result.code,
      errors: log.errors.length, attempts: attempts + 1
    });

    // A hard error does not clear by rerunning: the same missing backslash is
    // missing on every pass. Show it now rather than spending three more
    // passes to confirm the compiler is consistent about it.
    if (log.errors.length) break;

    // Bibtex once, after the first pass has recorded which citations the
    // document uses. Its own exit code 1 is only warnings; code 2 means the
    // .bib or a key is genuinely wrong, which the next pass will report as
    // undefined citations -- there is nothing to gain by stopping here.
    if (pass === 1 && wantBibtex && await hasCitations(run, job)) {
      const bibStarted = Date.now();
      const bib = await inside(run, `cd ${PROJECT_IN_CHROOT} && ${BIBTEX} ${quote(job)}`, { timeoutMs });
      bibtex = { ran: true, code: bib.code, ms: Date.now() - bibStarted };
      onStep({ type: "bibtex", code: bib.code, ms: bibtex.ms });
    }

    if (settled(log)) break;
    if (pass === maxPasses) break;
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
  let pdf = null;
  let dvi = null;
  let convert = null;
  if (spec.writes === "dvi") {
    dvi = await maybeRead(run, emulator, { path: `${job}.dvi` });
    if (dvi) {
      const convertStarted = Date.now();
      const converted = await inside(
        run, `cd ${PROJECT_IN_CHROOT} && ${spec.pdfFrom} ${quote(`${job}.dvi`)}`, { timeoutMs }
      );
      convert = { ran: true, code: converted.code, ms: Date.now() - convertStarted };
      if (converted.code === 0) {
        pdf = await maybeRead(run, emulator, { path: `${job}.pdf` });
      }
      onStep({
        type: "convert", code: convert.code, ms: convert.ms,
        engine: spec.pdfFrom.split(" ")[0]
      });
    }
  } else {
    pdf = await maybeRead(run, emulator, { path: `${job}.pdf` });
  }
  const synctexBytes = await maybeRead(run, emulator, { path: `${job}.synctex.gz` });
  const synctex = synctexBytes ? await parseSynctex(synctexBytes) : null;

  // The labels this compile produced, for the documents that point in. A
  // failed run's aux is partial, so it replaces nothing; an unchanged file is
  // left alone, so the project lane does not carry a rewrite whose only
  // difference is a date.
  if (log && !log.errors.length) {
    const aux = await maybeRead(run, emulator, { path: `${job}.aux` });
    const labels = aux ? labelsFromAux(new TextDecoder().decode(aux)) : new Map();
    if (labels.size) {
      for (const target of xrefTargets(await projectSources(), job)) {
        const text = xrefFile(labels, target.prefix, `Generated from ${job}.aux by the compile chain`);
        const bytes = new TextEncoder().encode(text);
        const current = await maybeRead(run, emulator, { path: target.file });
        if (current && new TextDecoder().decode(current) === text) continue;
        await write(run, emulator, { path: target.file, bytes });
        xrefs.push({ file: target.file, from: job, labels: labels.size });
        onStep({
          type: "xref", file: target.file, from: job, reader: target.reader,
          labels: labels.size
        });
      }
    }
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
    pdf,
    dvi,
    synctex,
    converged: settled(log),
    totalMs
  };
}

/**
 * Whether the log says another pass could change anything.
 *
 * Undefined citations and references clear once bibtex and the aux file have
 * had their turn, and the rerun warnings cover the rest -- a table of contents
 * or a changed label asks for another pass in exactly these words.
 */
function settled(log) {
  return log.errors.length === 0 &&
         log.citations.length === 0 &&
         log.references.length === 0 &&
         !log.warnings.some((w) => w.kind === "rerun");
}

/**
 * Whether an xref file is current: written after the document source whose
 * labels it carries. Compiled bytes can lag their source -- TeX's own habit --
 * so the test is by time of writing, and a document never compiled has no file
 * at all, which is the stalest state there is.
 */
async function xrefFresh(run, dep) {
  const project = `${MOUNTPOINT}/${PROJECT_DIR}`;
  const { ok } = await rc(
    run,
    `find ${quote(project)} -maxdepth 1 -name ${quote(dep.file)}` +
    ` -newer ${quote(`${project}/${dep.job}.tex`)} | grep -q .`
  );
  return ok;
}

/** Whether the first pass recorded any citations, which is what bibtex reads. */
async function hasCitations(run, job) {
  // Outside the chroot, so the disk path: the aux file is one of the project's
  // own files, which both views see.
  const aux = `${MOUNTPOINT}/${PROJECT_DIR}/${job}.aux`;
  const { ok } = await rc(run, `grep -q '^\\\\citation' ${quote(aux)} 2>/dev/null`);
  return ok;
}
