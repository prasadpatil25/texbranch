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
import { read, maybeRead, list, write, quote, importLines, PROJECT_DIR, PROJECT_IN_CHROOT } from "./files.js";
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
 * @param {string|null} [options.format] a preamble format for this job, as the
 *   chroot path without .fmt (src/tex/preamble.js), which every pass loads
 *   instead of reading the preamble; a pass that fails with it is run again
 *   without it, and the format is reported rejected when that one succeeds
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
 *   format: {used: boolean, rejected: boolean},
 *   totalMs: number
 * }>}
 */
export async function compile(run, emulator, {
  job = "main", compiler = DEFAULT_COMPILER, maxPasses = 4, wantBibtex = true,
  onStep = () => {}, timeoutMs = 900000, autoInstall = null, buildDependencies = true,
  format = null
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
  // preamble format, while it is trusted, rides every pass.
  let preamble = format;
  const formatOutcome = { used: false, rejected: false };
  const runPass = () => inside(
    run,
    `cd ${PROJECT_IN_CHROOT} && ${spec.command}` +
    (preamble ? ` -fmt=${quote(preamble)}` : "") +
    ` ${quote(`${job}.tex`)} > /dev/null`,
    { timeoutMs }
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

  // A root source read before the passes is read once: the import plan and
  // the xref scan below both want the document's own text, and each read is
  // three guest round trips. Sources do not change during a compile (the
  // xref files the chain writes are not sources).
  const sourceReads = new Map();
  const readSource = (path) => {
    if (!sourceReads.has(path)) sourceReads.set(path, maybeRead(run, emulator, { path }));
    return sourceReads.get(path);
  };

  // The project's file list, read once: the import plan wants the names of
  // the packages and classes the project ships, and the xref scan below wants
  // its root documents.
  let listing = null;
  const projectList = () => (listing ??= list(run, emulator));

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
  // The tool inputs pass 1 produced, and their digests when the tools read them.
  let indexed = [];
  let digests = new Map();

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
    // of the compile goes on without the format either way.
    if (preamble) {
      formatOutcome.used = true;
      if (log.errors.length) {
        preamble = null;
        result = await runPass();
        log = await readLog();
        if (!log.errors.length) {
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

    // The other programs a document can ask for between passes, the way
    // latexmk runs them: biber for biblatex, makeindex for \makeindex,
    // makeglossaries for glossaries, makeindex with nomencl's style for
    // \makenomenclature. Each one's input exists after pass 1 only if pass 1
    // wrote it (prepare() cleared the old ones), and a pass after the tool is
    // owed whether or not the log asks for one -- an index changes no warning
    // -- unless the tool wrote exactly the output pass 1 already read.
    if (pass === 1) {
      const outcome = await runTools(run, job, { timeoutMs, onStep });
      tools.push(...outcome.tools);
      rerun = outcome.changed;
      if (outcome.citationsFinal) citationsFinal = true;
      indexed = outcome.inputs;
      digests = outcome.digests;
    } else if (indexed.length) {
      // A later pass can move what the tools read: page numbers shift once a
      // table of contents or the index itself takes pages, and the .idx that
      // makeindex sorted names the old pages. latexmk reruns a tool whose
      // input changed; so does this. By content, not time -- every pass
      // rewrites the .idx, mostly with the same bytes.
      const now = await inputDigests(run, job, indexed);
      const moved = indexed.filter((ext) => now.get(ext) && now.get(ext) !== digests.get(ext));
      if (moved.length) {
        onStep({ type: "tool-rerun", pass, inputs: moved });
        const outcome = await runTools(run, job, { timeoutMs, onStep, only: new Set(moved) });
        tools.push(...outcome.tools);
        rerun = outcome.changed;
        for (const ext of moved) digests.set(ext, now.get(ext));
      }
    }

    if (!rerun && settled(log, { citationsFinal })) break;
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
  //
  // And the artifact must be this compile's. A fatal error writes no PDF, but
  // pdflatex does not delete the last one either, so a failed compile used to
  // hand the viewer -- and Publish -- the previous run's PDF as if it were
  // current. The signature taken before pass 1 is the test: an artifact whose
  // size and nanosecond mtime did not move was not written now. Its synctex
  // is the same age and is left with it.
  let pdf = null;
  let dvi = null;
  let convert = null;
  const stale = !await written(run, artifact, before);
  if (stale) {
    onStep({ type: "stale", file: artifact });
  } else if (spec.writes === "dvi") {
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
  const synctexBytes = stale ? null : await maybeRead(run, emulator, { path: `${job}.synctex.gz` });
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
    tools,
    stale,
    converged: settled(log),
    format: formatOutcome,
    totalMs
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
         !log.warnings.some((w) => w.kind === "rerun");
}

/** The tool inputs pass 1 writes, which prepare() clears before it. */
const TOOL_INPUTS = ["bcf", "idx", "glo", "acn", "nlo"];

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
 * them). One console command for both jobs. The signature -- size and
 * nanosecond mtime, from the guest's busybox stat -- is null when the
 * artifact is absent or the answer cannot be read; null never counts as
 * stale, so a guest that cannot say keeps the old behaviour.
 */
async function prepare(run, job, artifact) {
  const project = `${MOUNTPOINT}/${PROJECT_DIR}`;
  const { output } = await rc(
    run,
    `cd ${quote(project)} && j=${quote(job)} && for e in ${TOOL_INPUTS.join(" ")}; do rm -f "$j.$e"; done; ` +
    `echo "sig:$(stat -c '%s %y' ${quote(artifact)} 2>/dev/null)"`
  );
  return signatureIn(output);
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
 * as moved, so a guest that cannot say keeps the old behaviour.
 *
 * biber is not in the TeX image (its Alpine package drags a Perl XS stack
 * the image does not carry, and rebuilding the image would change its
 * identity and refuse every branch built on the old one), so its absence is
 * reported with the fix rather than left as undefined citations. biblatex's
 * `backend=bibtex` writes \citation lines and goes through the bibtex step.
 */
async function runTools(run, job, { timeoutMs, onStep, only = null }) {
  // One probe for every input, and for biber. Markers come from variables so
  // the echoed command (`has:$e`, `has:$b`) cannot read as an answer. A
  // rerun (`only`) names inputs already known to exist and skips the probe.
  let has = only;
  if (!has) {
    const probe = await inside(
      run,
      `cd ${PROJECT_IN_CHROOT} && j=${quote(job)}; for e in ${TOOL_INPUTS.join(" ")}; ` +
      `do test -f "$j.$e" && echo "has:$e"; done; b=biber; command -v $b >/dev/null && echo "has:$b"`,
      { timeoutMs }
    );
    has = new Set([...String(probe.output).matchAll(/has:([a-z]+)/g)].map((m) => m[1]));
  }
  const input = (ext) => has.has(ext);
  // The inputs a tool actually read, which is what a later pass is compared on.
  const inputs = [];
  // The outputs' digests from just before their tool rewrote them.
  const before = new Map();

  const tools = [];
  let citationsFinal = false;
  // Each tool's command digests the outputs it is about to rewrite first, so
  // knowing what they were costs no round trip. md5sum's lines carry the hex
  // digest, which the echoed command does not; a missing output prints
  // nothing (stderr is dropped) and so has no digest, which counts as moved.
  const tool = async (name, command, sources) => {
    const outputs = sources.map((ext) => quote(`${job}.${TOOL_OUTPUTS[ext]}`)).join(" ");
    const started = Date.now();
    const result = await inside(
      run, `cd ${PROJECT_IN_CHROOT} && { md5sum ${outputs} 2>/dev/null; ${command}; }`, { timeoutMs }
    );
    for (const [ext, digest] of outputDigestsIn(result.output)) before.set(ext, digest);
    inputs.push(...sources);
    const record = { tool: name, ran: true, code: result.code, ms: Date.now() - started };
    tools.push(record);
    onStep({ type: "tool", ...record });
  };

  if (input("bcf")) {
    if (has.has("biber") || only) await tool("biber", `biber ${quote(job)}`, ["bcf"]);
    else {
      citationsFinal = true;
      tools.push({ tool: "biber", ran: false, missing: true, code: null, ms: 0 });
      onStep({ type: "tool-missing", tool: "biber" });
    }
  }
  if (input("idx")) await tool("makeindex", `makeindex ${quote(`${job}.idx`)}`, ["idx"]);
  if (input("glo") || input("acn")) {
    await tool("makeglossaries", `makeglossaries ${quote(job)}`, ["glo", "acn"].filter(input));
  }
  if (input("nlo")) {
    await tool("nomencl", `makeindex ${quote(`${job}.nlo`)} -s nomencl.ist -o ${quote(`${job}.nls`)}`, ["nlo"]);
  }

  // One digest command for what the tools read and what they wrote: the
  // inputs are what a later pass is compared on, the outputs what decides
  // whether this pass is owed one.
  let digests = new Map();
  let changed = false;
  if (inputs.length) {
    const outputs = inputs.map((ext) => TOOL_OUTPUTS[ext]);
    digests = await inputDigests(run, job, [...new Set([...inputs, ...outputs])]);
    const moved = [...new Set(outputs)].filter((ext) => !digests.get(ext) || digests.get(ext) !== before.get(ext));
    changed = moved.length > 0;
    if (!changed) onStep({ type: "tool-unchanged", tools: tools.filter((t) => t.ran).map((t) => t.tool), outputs });
  }
  return { tools, citationsFinal, inputs, digests, changed };
}

/**
 * The content digests of a job's tool inputs, by extension, from one guest
 * command (busybox md5sum, outside the chroot). The marker's echo carries
 * `md5:$e:$(` and cannot match the pattern; an input that is not there, or a
 * guest that answers nothing, has no digest -- which never counts as change.
 */
async function inputDigests(run, job, exts) {
  const project = `${MOUNTPOINT}/${PROJECT_DIR}`;
  const { output } = await rc(
    run,
    `cd ${quote(project)} && j=${quote(job)}; for e in ${exts.join(" ")}; ` +
    `do [ -f "$j.$e" ] && echo "md5:$e:$(md5sum < "$j.$e")"; done`
  );
  return digestsIn(output);
}

/** The `md5:<ext>:<digest>` lines a guest command answered, by extension. */
function digestsIn(output) {
  const digests = new Map();
  for (const m of String(output).matchAll(/md5:([a-z]+):([0-9a-f]{32})/g)) digests.set(m[1], m[2]);
  return digests;
}

/** md5sum's own `<digest>  <job>.<output>` lines, by the output's extension. */
function outputDigestsIn(output) {
  const exts = Object.values(TOOL_OUTPUTS).join("|");
  const digests = new Map();
  for (const m of String(output).matchAll(new RegExp(`^([0-9a-f]{32}) +.*\\.(${exts})\\r?$`, "gm"))) {
    digests.set(m[2], m[1]);
  }
  return digests;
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
