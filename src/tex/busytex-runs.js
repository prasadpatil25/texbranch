// The engine runs of a BusyTeX compile, as the page's worker shapes them
// (busytex-worker.js).
//
// BusyTeX's pipeline has one shape for every document: the engine once in
// batchmode, bibtex and makeindex when their inputs appear, then up to three
// more passes while the log asks for one -- and for pdfTeX a last
// nonstopmode pass after the batchmode pass that settled. So a one-page
// pdfLaTeX document was three engine runs, and a draft with one \ref to a
// label that exists nowhere four: "There were undefined references" is one
// of the pipeline's rerun patterns, and no pass ever changes it.
//
// A TeX run is a function of the files it reads. One whose files are, byte
// for byte, the ones the run before it read -- when that run wrote back
// exactly what it read and nothing has changed them since -- would write the
// same files again. Such a run is left out: the pipeline is handed the run
// before's answer, and the files stay as that run left them, which is what
// this one would have left. The test is by content, as latexmk's is: every
// pass rewrites the .aux, mostly with the same bytes. Only two things may
// differ between the runs compared, and neither reaches a file: pdfTeX's
// interaction mode (batchmode before the last pass, nonstopmode for it) and
// its --output-format=pdf, which the pdflatex format already chooses.
//
// The same hook decodes pdfTeX's ^^xx escapes in the .aux before bibtex8
// reads it (bibtex8.js): at the run itself, on the filesystem it is handed,
// so a module the pipeline reloads is covered too.

/** The engines whose runs read back what an earlier run wrote. */
export const TEX_PROGRAMS = new Set(["pdflatex", "xelatex", "lualatex", "luahblatex"]);

/**
 * What a run writes and no later run reads: the artifacts and the
 * transcripts, and biblatex's .bcf and .run.xml, which are biber's and
 * latexmk's to read. Left in the comparison, they would make every run look
 * changed (the log names the run's own time; a compile's first run writes a
 * .bcf it did not have) without telling anything.
 */
const NOT_READ_BACK = /\.(?:pdf|xdv|dvi|log|blg|ilg|fls|fdb_latexmk|synctex|synctex\.gz|bcf|run\.xml)$/i;

/**
 * A file larger than this is known by its size and time, not its bytes: the
 * project's figures and fonts, which no run writes. A file a run did write
 * has a new time, and counts as changed -- the safe answer.
 */
const COPY_LIMIT = 1 << 20;

/**
 * The files under `root` a TeX run can read back, path -> {size, time, bytes}.
 * An entry of `previous` whose size and time are unchanged is the same file
 * and is taken as it is, so a project's sources are read once a compile.
 *
 * @param {Object} FS an Emscripten filesystem: readdir, stat, isDir, isFile, readFile
 * @param {string} root
 * @param {Map|null} [previous]
 * @returns {Map<string, {size: number, time: number, bytes: Uint8Array|null}>}
 */
export function filesState(FS, root, previous = null) {
  const state = new Map();
  const walk = (dir) => {
    let names;
    try { names = FS.readdir(dir); } catch { return; }
    for (const name of names) {
      if (name === "." || name === "..") continue;
      const path = `${dir}/${name}`;
      let stat;
      try { stat = FS.stat(path); } catch { continue; }
      if (FS.isDir(stat.mode)) { walk(path); continue; }
      if (!FS.isFile(stat.mode) || NOT_READ_BACK.test(name)) continue;
      const time = +stat.mtime;
      const kept = previous && previous.get(path);
      if (kept && kept.size === stat.size && kept.time === time) {
        state.set(path, kept);
        continue;
      }
      let bytes = null;
      if (stat.size <= COPY_LIMIT) {
        try { bytes = FS.readFile(path); } catch { continue; }
      }
      state.set(path, { size: stat.size, time, bytes });
    }
  };
  walk(root);
  return state;
}

/** Whether two filesStates hold the same files with the same contents. */
export function sameFiles(a, b) {
  if (!a || !b || a.size !== b.size) return false;
  for (const [path, x] of a) {
    const y = b.get(path);
    if (!y || x.size !== y.size) return false;
    if (x === y) continue;
    if (x.bytes && y.bytes) {
      for (let i = 0; i < x.bytes.length; i++) if (x.bytes[i] !== y.bytes[i]) return false;
    } else if (x.time !== y.time) {
      return false;
    }
  }
  return true;
}

/**
 * A run's command as far as its files are concerned: without the interaction
 * mode and pdfTeX's default output format, which change only what reaches
 * the terminal.
 */
export function runKey(cmd) {
  return cmd.filter((arg) => !/^--?interaction=/.test(arg) && arg !== "--output-format=pdf").join("\u0000");
}

/**
 * Shape a BusyTeX pipeline's runs (header), once per pipeline: its
 * `_run_cmd`, through which every engine, bibtex8, makeindex and xdvipdfmx
 * run passes with the filesystem and the paths it uses, and its `compile`,
 * which starts each compile with nothing remembered and reports what was
 * left out. The returned handle counts the compile's engine runs.
 *
 * @param {Object} pipeline BusyTeX's BusytexPipeline instance
 * @param {Object} [options]
 * @param {(bytes: Uint8Array) => Uint8Array|null} [options.decodeCaretEscapes] bibtex8.js's
 * @param {Object} [options.formats] busytex-format.js's TabFormats: the document's preamble, dumped
 * @returns {{runs: number, skipped: number, last: Object|null, reset: () => void}|null}
 */
export function shapeRuns(pipeline, { decodeCaretEscapes = null, formats = null } = {}) {
  if (!pipeline || typeof pipeline._run_cmd !== "function") return null;
  if (pipeline.__rrdRuns) return pipeline.__rrdRuns;
  const runCmd = pipeline._run_cmd;
  const handle = {
    runs: 0, skipped: 0, last: null, inputs: null, halt: false, carried: null, formats,
    // Between compiles: the last one's preamble made a format for the next.
    // A crash in it leaves an engine whose next run fails too ("mitem ==
    // NULL", measured), so that one is replaced here, while nobody waits.
    async prepare() {
      if (!formats) return { state: "skipped", ms: 0 };
      const answer = await formats.prepare(pipeline, runCmd, handle.last);
      if (answer.crashed) freshEngine(pipeline);
      return answer;
    },
    reset() { this.runs = 0; this.skipped = 0; this.last = null; this.inputs = null; }
  };

  pipeline._run_cmd = function (Module, FS, cmd, errorMessages, verbose, logPath, blgPath, auxPath, ...rest) {
    const program = cmd[0];
    // Stop on first error (`halt`, set by the worker per compile). The
    // pipeline runs pdfTeX and LuaHBTeX with --halt-on-error and XeTeX
    // without; each is given the page's choice instead. Off, TeX goes on past
    // an error as the machine and GitHub do, and a PDF still comes of it:
    // with the pipeline's flag, the first error of any kind (one undefined
    // command, measured) ended a pdfLaTeX or LuaLaTeX compile with no PDF
    // where XeLaTeX gave its pages.
    const halts = cmd.some((arg) => /^--?halt-on-error$/.test(arg));
    if (handle.halt && TEX_PROGRAMS.has(program) && !halts) {
      cmd = [program, "--halt-on-error", ...cmd.slice(1)];
    } else if (!handle.halt && TEX_PROGRAMS.has(program) && halts) {
      cmd = cmd.filter((arg) => !/^--?halt-on-error$/.test(arg));
    }
    if (!TEX_PROGRAMS.has(program)) {
      // The .aux goes back as TeX wrote it once bibtex8 has read it: left
      // decoded, the next run read other bytes than the last one wrote, so a
      // document with an accented heading and a classic \bibliography never
      // reached its fixed point (three runs where one was enough, measured).
      const raw = program === "bibtex8" && decodeCaretEscapes ? decodeAux(FS, auxPath, decodeCaretEscapes) : null;
      try {
        return runCmd.call(this, Module, FS, cmd, errorMessages, verbose, logPath, blgPath, auxPath, ...rest);
      } finally {
        if (raw) FS.writeFile(auxPath, raw);
      }
    }

    const root = this.project_dir;
    const last = handle.last;
    const before = filesState(FS, root, last && last.after);
    if (last && last.exitCode === 0 && last.key === runKey(cmd) &&
        sameFiles(last.before, last.after) && sameFiles(before, last.before)) {
      handle.skipped++;
      // The pipeline's own record of a run, as _run_cmd would have pushed it.
      const logs = rest[rest.length - 1];
      if (Array.isArray(logs)) {
        logs.push({
          cmd: cmd.join(" "), texmflog: "", missfontlog: "", log: last.log.trim(), aux: last.aux.trim(),
          stdout: "", stderr: "", exit_code: last.exitCode
        });
      }
      if (typeof this.print === "function") {
        this.print(`$ # ${program} not run again: it would read the files the last run read and wrote back`);
      }
      return { exit_code: last.exitCode, log: last.log };
    }

    handle.runs++;
    const started = clock();
    const fast = formats && !handle.clean ? formats.commandWith(FS, root, cmd, handle.inputs) : null;
    handle.fast = !!fast;
    let result = runCmd.call(this, Module, FS, fast || cmd, errorMessages, verbose, logPath, blgPath, auxPath, ...rest);
    // An error in a run that loaded the format is run again without it, so
    // the error shown is the document's; if there is none then, the format
    // was the cause and is dropped.
    if (fast && /^! /m.test(String((result && result.log) ?? ""))) {
      const logs = rest[rest.length - 1];
      if (Array.isArray(logs)) logs.pop();
      for (const [path, file] of before) if (file.bytes) FS.writeFile(path, file.bytes);
      result = runCmd.call(this, Module, FS, cmd, errorMessages, verbose, logPath, blgPath, auxPath, ...rest);
      if (!/^! /m.test(String((result && result.log) ?? ""))) formats.refuse();
    }
    // Not stopping on errors, a run that wrote its pages is not a failure,
    // as on the machine: the pipeline ends the compile at a run whose
    // terminal output names an error, and LuaHBTeX runs in nonstopmode on
    // every pass, so one undefined command lost a PDF its log says was
    // written (2 pages, measured). A run that wrote nothing still fails.
    if (!handle.halt && result && result.exit_code !== 0 && wrotePages(result.log)) {
      result = { ...result, exit_code: 0 };
    }
    handle.last = {
      key: runKey(cmd), cmd, ms: clock() - started, names: handle.inputs, before, after: filesState(FS, root, before),
      log: String((result && result.log) ?? ""), aux: readText(FS, auxPath),
      exitCode: result ? result.exit_code : 1
    };
    return result;
  };

  if (typeof pipeline.compile === "function") {
    const compile = pipeline.compile;
    pipeline.compile = async function (...args) {
      handle.reset();
      // What the page carried here from the job's last compile is written by
      // the runs again, not a source: it is reported back with the rest.
      // Taken for an input, it was reported by no compile it was handed to,
      // so every second compile of a document started from scratch.
      const carried = new Set(handle.carried || []);
      handle.inputs = new Set((Array.isArray(args[0]) ? args[0] : [])
        .map((file) => String(file.path)).filter((path) => !carried.has(path)));
      let result;
      handle.fast = false;
      try {
        result = await compile.apply(this, args);
      } catch (err) {
        // The engine crashed in a run that had loaded the format: what the
        // body uses may be what the format lost. The same compile again on a
        // new engine, from the sources; a crash without one is the engine's.
        if (!handle.fast) throw err;
        handle.fast = false;
        formats.refuse();
        freshEngine(this);
        const { inputs } = handle;
        handle.reset();
        handle.inputs = inputs;
        result = await compile.apply(this, args);
      }
      if (!result || typeof result !== "object") return result;
      const last = handle.last;
      return {
        ...result, tex_runs: handle.runs, tex_runs_skipped: handle.skipped,
        // Whether the last engine run wrote back exactly what it read, and
        // what the runs wrote that a later compile's first run would read
        // back (the page hands it to the next compile: busytex.js).
        fixed_point: last ? sameFiles(last.before, last.after) : false,
        generated: last ? generatedFiles(last.after, this.project_dir, handle.inputs) : {}
      };
    };
  }
  pipeline.__rrdRuns = handle;
  return handle;
}

/**
 * Another engine in place of one that crashed, with the packs it was made
 * with: the pipeline's own way to load one, as its constructor does.
 */
function freshEngine(pipeline) {
  pipeline.Module = pipeline.reload_module(pipeline.env, pipeline.project_dir, pipeline.preload_data_packages_js, false);
  // The next compile awaits it and says what is wrong.
  pipeline.Module.catch(() => {});
}

const clock = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

/** Whether a TeX log says the run wrote pages: `Output written on main.pdf (2 pages, ...)`. */
export function wrotePages(log) {
  return /^Output written on .+\((?:[1-9]\d*) pages?\b/m.test(String(log ?? ""));
}

/**
 * The files a compile's runs wrote that a later run reads back -- the .aux
 * and those of \include d files, the contents lists, hyperref's outline,
 * bibtex8's .bbl -- by their path in the project, as bytes: the last run's
 * state (filesState(): no artifact, no transcript) less the sources the
 * compile was given (what an earlier compile's runs wrote, handed back, is
 * not one), and less the .bcf, which every run writes anew.
 */
export function generatedFiles(state, root, inputs = new Set()) {
  const out = {};
  if (!state) return out;
  for (const [path, file] of state) {
    if (!path.startsWith(`${root}/`) || !file.bytes) continue;
    const relative = path.slice(root.length + 1);
    if (inputs.has(relative) || /\.bcf$/i.test(relative)) continue;
    out[relative] = file.bytes;
  }
  return out;
}

/**
 * pdfTeX's ^^xx escapes decoded in place, before bibtex8 reads the .aux
 * (bibtex8.js). The bytes as they were, for the caller to put back, or null
 * when nothing was decoded.
 */
function decodeAux(FS, path, decode) {
  try {
    const raw = FS.readFile(path);
    const decoded = decode(raw);
    if (!decoded) return null;
    FS.writeFile(path, decoded);
    return raw;
  } catch {
    // The engine's own error is the one to report.
    return null;
  }
}

function readText(FS, path) {
  try { return String(FS.readFile(path, { encoding: "utf8" })); } catch { return ""; }
}
