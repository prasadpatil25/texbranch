// Getting a project's files between the browser and the machine's disk.
//
// Two constraints shape every function here. First, the serial console cannot
// carry a file: its tail window is 400 characters and a log is kilobytes, so
// anything larger than a line has to travel through the emulator's 9p share --
// the browser writes with create_file, the guest copies to or from /mnt with a
// short command, and the browser reads back with read_file. Second, the guest
// sees the project at /project inside the chroot and at /disk/project outside
// it, and the two views are the same files: compile writes under /project,
// these helpers move bytes under /disk/project, and neither has to know about
// the other's paths.
//
// Every function takes `run` and `emulator` so the logic can be tested without
// a virtual machine, the same way the guest helpers are.

import { MOUNTPOINT, TRANSFER, MountError, MISSING, UNKNOWN, rc } from "../guest/fs.js";
import { tar, untar } from "./archive.js";

/** Where the project lives on the disk, relative to the mount. */
export const PROJECT_DIR = "project";

/** The project as the chroot sees it, which is where the engine runs. */
export const PROJECT_IN_CHROOT = "/project";

/**
 * Reject a path that would leave the project.
 *
 * Absolute paths and `..` segments are the whole of the attack surface a file
 * named by a browser can present to a shell on the disk; both are refused
 * before anything is interpolated into a command. Control characters are
 * refused for a different reason: a command reaches the guest as one console
 * line, so a newline inside a name would end the command early and start a
 * second one. Spaces and quotes are ordinary -- file names come from the
 * user's disk and `Resume v0.11.tex` is one -- and `quote` below carries them.
 */
export function safePath(path) {
  if (!path || typeof path !== "string") throw new Error("a file name is required");
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) {
    throw new Error(`${JSON.stringify(path)} is absolute; project files are named relative to the project`);
  }
  if (path.split("/").includes("..")) {
    throw new Error(`${JSON.stringify(path)} climbs out of the project`);
  }
  if (/[\u0000-\u001f\u007f]/.test(path)) {
    throw new Error(`${JSON.stringify(path)} contains a control character; a guest command is one console line and cannot carry one`);
  }
  return path;
}

/**
 * A value as one word in a guest shell command, paths and job names alike.
 *
 * The interpolation points that build /bin/sh command lines carry the user's
 * own names. An uploaded "Resume v0.11.tex" reached `cp` as two words and the
 * upload failed with nothing to read; single quotes make the shell take the
 * name literally, and a literal quote inside has to leave and re-enter them,
 * which is the only way single-quoted sh has to carry one. The mountpoints and
 * generated share names need none of this, but quoting every value keeps one
 * rule to follow at the next interpolation point.
 */
export function quote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * A name in the 9p share unique to this call.
 *
 * The share is one flat namespace in browser memory, and two operations can
 * overlap -- a debounced save racing a compile that is reading the log. A
 * unique name means neither can pick up the other's file, and the guest deletes
 * it once it has been copied.
 */
let shareSeq = 0;
function shareName(kind) {
  return `${kind}-${Date.now().toString(36)}-${(shareSeq++).toString(36)}`;
}

/**
 * Read a file the guest has just written to the share.
 *
 * v86 answers "File not found" for a file that exists but was never written
 * to. A shell redirect with no output and the copy of a zero-byte project
 * file both create the inode and leave it without a data buffer; get_data
 * returns null for that, and the emulator's read_file wrapper turns null into
 * the same rejection a missing file gets. By the time this runs, the guest
 * has confirmed the write -- the redirect's status in list(), the test -f and
 * the copy's status in read() -- so not-found can only mean the bytes are
 * legitimately empty. Genuine absence is ruled out before the copy, and a
 * copy that fails is caught by its status rather than landing here.
 */
async function readBack(emulator, share) {
  try {
    return await emulator.read_file(share);
  } catch (err) {
    if (err && err.message === "File not found") return new Uint8Array(0);
    throw err;
  }
}

/**
 * Take a file out of the share once the guest or the browser is done with it.
 *
 * The share is the emulator's own in-memory filesystem, so the browser can
 * unlink the file there itself (v86's fs9p.DeleteNode) instead of asking the
 * guest for an `rm`: one guest round trip less on every read, write, list
 * and scan, which a compile makes about eight of. Safe because every share
 * name is unique to its call and the guest has closed the file by now; the
 * kernel's 9p client keeps no dentry for it that a later lookup could trust.
 * An emulator without it -- the suites' fakes, a share mounted elsewhere --
 * gets the guest's rm, as before.
 */
async function dropShare(run, emulator, share, transfer) {
  const fs9p = emulator && emulator.fs9p;
  if (transfer === TRANSFER && fs9p && typeof fs9p.DeleteNode === "function") {
    try {
      fs9p.DeleteNode(share);
      return;
    } catch { /* the guest can still remove it */ }
  }
  await rc(run, `rm -f ${quote(`${transfer}/${share}`)}`);
}

/**
 * Put a file on the disk, from bytes the browser holds.
 *
 * @param {Function} run the guest runner
 * @param {{create_file: Function}} emulator the 9p side of the emulator
 * @param {Object} options
 * @param {string} options.path relative to the project
 * @param {Uint8Array} options.bytes
 * @returns {Promise<{path: string, bytes: number}>}
 */
export async function write(run, emulator, {
  path, bytes, mountpoint = MOUNTPOINT, transfer = TRANSFER
} = {}) {
  safePath(path);
  if (!(bytes instanceof Uint8Array)) throw new Error("bytes must be a Uint8Array");

  const share = shareName("in");
  const target = `${mountpoint}/${PROJECT_DIR}/${path}`;
  const dir = target.slice(0, target.lastIndexOf("/"));

  await emulator.create_file(share, bytes);
  try {
    // mkdir first: a project file can sit in a subdirectory the disk has not
    // seen yet, and cp does not make one.
    const { ok, output } = await rc(
      run, `mkdir -p ${quote(dir)} && cp ${quote(`${transfer}/${share}`)} ${quote(target)} 2>&1`
    );
    if (!ok) {
      throw new MountError(UNKNOWN, `writing ${path} onto the disk failed.`, output);
    }
  } finally {
    // The share is memory; leaving a copy there would outlive its usefulness
    // and confuse the next operation that lists it.
    await dropShare(run, emulator, share, transfer);
  }
  return { path, bytes: bytes.length };
}

/**
 * Write and delete many project files in one guest command.
 *
 * Restoring a version rewrote its files one write() at a time and removed
 * the extras one remove() at a time. Measured on the guest, thirty small
 * files took 2.7 s that way; a script of thirty cp's in one command still
 * took 1.4-1.9 s, because the cost is not the round trip but each file's
 * read through 9p (~45 ms, where a local cp is ~5 ms). So the writes travel
 * as one tar archive (archive.js tar()) and one `tar -x` unpacks them: 0.1-
 * 0.2 s for the same thirty, directories and empty files included. `-m`
 * gives each file the time of its writing, not the archive's whole second,
 * so the nanosecond signatures scan() and readProject() compare still see
 * every rewrite; `-o` leaves it root's, as a cp would. A script in the share
 * runs the unpack and the deletions, so one short command does it all with
 * no line-length limit to chunk around. It stops at the first failure
 * (`set -e`), and what it did before stays done, as a loop of write()s would
 * have left it.
 *
 * @param {Function} run the guest runner
 * @param {{create_file: Function}} emulator the 9p side
 * @param {Object} changes
 * @param {Array<{path: string, bytes: Uint8Array}>} [changes.writes]
 * @param {string[]} [changes.removes]
 * @returns {Promise<{written: number, removed: number}>}
 */
export async function apply(run, emulator, {
  writes = [], removes = [], mountpoint = MOUNTPOINT, transfer = TRANSFER
} = {}) {
  for (const { path, bytes } of writes) {
    safePath(path);
    if (!(bytes instanceof Uint8Array)) throw new Error(`bytes for ${path} must be a Uint8Array`);
  }
  for (const path of removes) safePath(path);
  if (!writes.length && !removes.length) return { written: 0, removed: 0 };

  const root = `${mountpoint}/${PROJECT_DIR}`;
  const shares = [];
  const lines = ["set -e"];
  try {
    if (writes.length) {
      const archive = shareName("in");
      shares.push(archive);
      await emulator.create_file(archive, tar(writes));
      lines.push(`mkdir -p ${quote(root)}`, `tar -x -m -o -f ${quote(`${transfer}/${archive}`)} -C ${quote(root)}`);
    }
    for (const path of removes) lines.push(`rm -f ${quote(`${root}/${path}`)}`);
    const script = shareName("apply");
    shares.push(script);
    await emulator.create_file(script, new TextEncoder().encode(lines.join("\n") + "\n"));
    const { ok, output } = await rc(run, `sh ${quote(`${transfer}/${script}`)} 2>&1`);
    if (!ok) {
      throw new MountError(UNKNOWN, `writing ${writes.length} and removing ${removes.length} files failed.`, output);
    }
  } finally {
    for (const share of shares) await dropShare(run, emulator, share, transfer);
  }
  return { written: writes.length, removed: removes.length };
}

/**
 * Run a shell script outside the chroot, its words quoted, and hand back what
 * it printed -- through the share, not the console. The console's tail keeps
 * 400 characters, and a command's answer read from there loses its start to
 * whatever the command printed after it: the digests a tool's command took
 * before running it came back empty for makeglossaries and biber every time,
 * pushed out by their own banners. The script travels through the share too,
 * so it is not held to the console's line either. A script that left no
 * answer at all printed nothing, as far as its caller can tell: these are
 * questions whose callers treat no answer as the old behaviour. `input`,
 * when given, is the script's stdin, through the share as well -- a list of
 * any length.
 *
 * @returns {Promise<string>}
 */
export async function scriptOutput(run, emulator, script, args = [], { input = null, transfer = TRANSFER } = {}) {
  const file = shareName("script");
  const out = shareName("out");
  const stdin = input ? shareName("in") : null;
  await emulator.create_file(file, new TextEncoder().encode(script));
  if (stdin) await emulator.create_file(stdin, input);
  try {
    await rc(run, `sh ${quote(`${transfer}/${file}`)} ${args.map(quote).join(" ")}` +
      `${stdin ? ` < ${quote(`${transfer}/${stdin}`)}` : ""} > ${quote(`${transfer}/${out}`)} 2>/dev/null; true`);
    try {
      return new TextDecoder().decode(await readBack(emulator, out));
    } catch {
      return "";
    }
  } finally {
    await dropShare(run, emulator, file, transfer);
    if (stdin) await dropShare(run, emulator, stdin, transfer);
    await dropShare(run, emulator, out, transfer);
  }
}

/**
 * Read many project files off the disk in one guest command.
 *
 * The reading half of apply(), for the same reason: each file read through
 * 9p on its own cost ~45 ms, so the guest tars the named files into the
 * share in one process and the page unpacks the archive with untar().
 * Measured on the guest, 42 files (1.1 MB) came back in 0.36-0.47 s, and
 * with a 16 MB figure among them in 1.3-1.9 s -- about 10-15 MB/s through
 * the share. Names travel in a list file in the share, never on the console
 * line, so their number and their bytes are not limited by it.
 * `--no-recursion` keeps a name that turned out to be a directory from
 * dragging its contents in. A path that is missing, or is not a regular
 * file, is absent from the result rather than an error: tar says so on
 * stderr, which is dropped, and goes on with the rest.
 *
 * @param {Function} run the guest runner
 * @param {{create_file: Function, read_file: Function}} emulator the 9p side
 * @param {string[]} paths relative to the project
 * @returns {Promise<Map<string, Uint8Array>>} path -> bytes, for those on the disk
 */
export async function readMany(run, emulator, paths, options = {}) {
  for (const path of paths) safePath(path);
  const found = await readDiskMany(run, emulator, paths.map((path) => `${PROJECT_DIR}/${path}`), options);
  const files = new Map();
  for (const path of paths) {
    const bytes = found.get(`${PROJECT_DIR}/${path}`);
    if (bytes) files.set(path, bytes);
  }
  return files;
}

/**
 * readMany() for paths named relative to the disk, so one command can read
 * project files and a file the machine keeps beside them (pull() reads the
 * project's record, src/tex/project.js BASE_PATH, with the files it
 * describes).
 *
 * @returns {Promise<Map<string, Uint8Array>>} disk path -> bytes, for those on the disk
 */
export async function readDiskMany(run, emulator, paths, {
  mountpoint = MOUNTPOINT, transfer = TRANSFER
} = {}) {
  for (const path of paths) safeDiskPath(path);
  if (!paths.length) return new Map();
  const names = shareName("names");
  const archive = shareName("out");
  try {
    await emulator.create_file(names, new TextEncoder().encode(paths.join("\n") + "\n"));
    await rc(
      run,
      `tar -c --no-recursion -f ${quote(`${transfer}/${archive}`)} -C ${quote(mountpoint)} -T ${quote(`${transfer}/${names}`)} 2>/dev/null; true`
    );
    const wanted = new Set(paths);
    const found = new Map();
    for (const [path, bytes] of untar(await readBack(emulator, archive))) {
      if (wanted.has(path)) found.set(path, bytes);
    }
    return found;
  } finally {
    await dropShare(run, emulator, names, transfer);
    await dropShare(run, emulator, archive, transfer);
  }
}

/**
 * Files from the machine's own TeX tree, by name: where kpsewhich finds each
 * inside the chroot, read out in one archive.
 *
 * The WASM pdfLaTeX lane asks for what its packs lack (src/tex/busytex.js):
 * the machine's tree is the same TeX Live release as those packs, so a file
 * taken from it is the version the packs would have carried, and the
 * machine is always running beside a WASM compile, which reads the project
 * through it anyway. One guest command whatever the number: the names go to
 * one kpsewhich through a list in the share (one process -- each is ~0.4 s
 * of kpathsea start-up), the paths it prints to tar, and the archive back
 * through the share. A name kpsewhich does not find is absent from the
 * result, as is any the guest could not read; a machine with no TeX, or no
 * distribution at all, finds nothing. Names are file names only (a word with
 * an extension), so none can reach kpsewhich as an option or a path. The
 * XeLaTeX lane (Tectonic, removed) asked the same way, as `xelatex`, and with
 * `packages`: a file found in its package's directory of the tree
 * (tex/latex/tcolorbox/) comes with every file of that directory, so the
 * package reaches the engine whole and in one version. File by file, it came
 * a fatal error at a time -- tcolorbox's libraries are \input by name as
 * \tcbuselibrary needs them, fifteen of them for the Inria poster's `[most]`
 * -- and joined to whatever part of the package the engine already had: a
 * vendored pack's tcolorbox.sty 6.10.0 refused the machine's 6.9.0
 * libraries.
 *
 * @param {Function} run the guest runner
 * @param {{create_file: Function, read_file: Function}} emulator the 9p side
 * @param {string[]} names e.g. ["algorithm.sty", "IEEEtran.bst"]
 * @param {Object} [options]
 * @param {string} [options.progname] the engine kpsewhich looks up for
 * @param {boolean} [options.packages] whether a package file brings its directory
 * @returns {Promise<Map<string, Uint8Array>>} name -> bytes, for those found
 *   (and, with `packages`, the files of their directories, by name)
 */
export async function treeFiles(run, emulator, names, {
  mountpoint = MOUNTPOINT, transfer = TRANSFER, progname = "pdflatex", packages = false
} = {}) {
  if (!/^[a-z]+$/.test(progname)) throw new Error(`${JSON.stringify(progname)} is not an engine name`);
  const wanted = [...new Set(names)].filter((name) => TREE_NAME.test(name));
  if (!wanted.length) return new Map();
  const list = shareName("names");
  const paths = shareName("paths");
  const archive = shareName("out");
  const script = shareName("tree");
  const share = (name) => quote(`${transfer}/${name}`);
  try {
    await emulator.create_file(list, new TextEncoder().encode(wanted.join("\n") + "\n"));
    await emulator.create_file(script, new TextEncoder().encode(TREE_SCRIPT));
    await rc(run, `sh ${share(script)} ${quote(mountpoint)} ${share(list)} ${share(paths)} ${share(archive)} ` +
      `${progname} ${packages ? 1 : 0} 2>/dev/null; true`);
    const asked = new Set(wanted);
    const found = new Map();
    for (const [path, bytes] of untar(await readBack(emulator, archive))) {
      const name = path.split("/").pop();
      if ((packages || asked.has(name)) && !found.has(name)) found.set(name, bytes);
    }
    return found;
  } finally {
    for (const name of [list, paths, archive, script]) await dropShare(run, emulator, name, transfer);
  }
}

/**
 * Every file of a TeX Live package's container, unpacked in memory and never
 * installed: what BusyTeX takes for a package the machine does not have
 * (app/tex.js machineTree()).
 *
 * Installing it would have been simpler -- the machine's installer, once,
 * the package on the disk for good -- and it was measured: Lato is 1,835
 * files and 48 MB unpacked, the install wrote 470 chunks, and the next sync
 * uploaded 117.5 MB to the branch for a compile that never needed the
 * package on the disk. So the container (from the share, or from the disk's
 * own archive cache when `bytes` is null) is copied into the tmpfs over the
 * chroot's /run -- the one preamble formats use, which the caller mounts
 * (preamble.js ensureFormatDir()); the script refuses to run without it, so
 * nothing can land on the disk -- unpacked there by the chroot's xz (the
 * outer guest has none), read back as one archive through the share, and
 * removed. The container's tlpkg/ (its own metadata) is left out. A
 * session pays the unpack again; the page keeps the files for the rest of it.
 *
 * @param {Function} run the guest runner
 * @param {{create_file: Function, read_file: Function}} emulator the 9p side
 * @param {{file: string, bytes: Uint8Array|null}} container its name
 *   (`lato.tar.xz`), and its bytes, or null to use the disk's cached copy
 * @returns {Promise<Map<string, Uint8Array>>} file name -> bytes, every file the package carries
 * @throws {MountError} when the guest could not unpack it
 */
export async function containerFiles(run, emulator, { file, bytes = null }, {
  mountpoint = MOUNTPOINT, transfer = TRANSFER
} = {}) {
  if (!CONTAINER_NAME.test(file || "")) throw new Error(`not a TeX Live container: ${JSON.stringify(file)}`);
  const source = bytes ? shareName("in") : null;
  const archive = shareName("out");
  const script = shareName("unpack");
  const share = (name) => quote(`${transfer}/${name}`);
  try {
    if (source) await emulator.create_file(source, bytes);
    await emulator.create_file(script, new TextEncoder().encode(CONTAINER_SCRIPT));
    const { ok, output } = await rc(run,
      `sh ${share(script)} ${quote(mountpoint)} ${quote(file)} ${source ? share(source) : "''"} ${share(archive)} 2>&1`);
    if (!ok) throw new MountError(UNKNOWN, `unpacking ${file} in memory failed.`, output);
    const files = new Map();
    for (const [path, data] of untar(await readBack(emulator, archive))) {
      const name = path.split("/").pop();
      if (name && !files.has(name)) files.set(name, data);
    }
    return files;
  } finally {
    for (const name of [source, archive, script].filter(Boolean)) await dropShare(run, emulator, name, transfer);
  }
}

/** A TeX Live container's name, as repo.json gives it. */
const CONTAINER_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*\.tar\.xz$/;

/**
 * containerFiles()'s script, outside the chroot: $1 the disk's mount, $2 the
 * container's name, $3 its copy in the share (or empty for the disk's own
 * archive cache), $4 the archive to write. Every step must succeed; the
 * tmpfs is cleared on the way out either way.
 */
const CONTAINER_SCRIPT = [
  'root=$1; name=$2; src=$3; out=$4',
  'd="$root/run/rrd-tl"',
  // Memory only: without the tmpfs over /run this would unpack onto the disk.
  'mount | grep -q " $root/run type tmpfs " || { echo "no tmpfs over $root/run"; exit 3; }',
  'rm -rf "$d" && mkdir -p "$d/unpacked" || exit 1',
  'if [ -n "$src" ]; then cp "$src" "$d/c.tar.xz"; else cp "$root/var/cache/tlnet/archive/$name" "$d/c.tar.xz"; fi || { rm -rf "$d"; exit 1; }',
  "chroot \"$root\" /bin/sh -c 'cd /run/rrd-tl/unpacked && xz -dc ../c.tar.xz | tar -x' || { rm -rf \"$d\"; exit 1; }",
  'rm -rf "$d/c.tar.xz" "$d/unpacked/tlpkg"',
  '(cd "$d/unpacked" && tar -c -f "$out" .) 2>/dev/null; s=$?',
  'rm -rf "$d"',
  'exit $s',
  ""
].join("\n");

/**
 * What the machine has of the programs a compile ran through shell escape,
 * for shellEscapeNotes() in log.js: the log says a program was run, never
 * whether it was found, and the console's `sh: ...: not found` is gone by
 * then. For each name, inside the chroot and with the compile's PATH: the
 * command it finds; when it finds none, a TeX Live script by that name in
 * the tree's scripts/ (a package's program kept there with no link in a bin
 * directory: TeX Live puts the links in .ARCH packages, which installFromTl()
 * skips); and the interpreter the #! line of either names, and whether the
 * machine has it. One guest command, its answer through the share. Names
 * that are not program names are not asked.
 *
 * @param {string[]} programs
 * @returns {Promise<Array<{program: string, path: string|null, script: string|null,
 *   interpreter: string|null, interpreterFound: boolean|null}>>} one entry
 *   per name the machine answered for; none when it could not be asked
 */
export async function shellPrograms(run, emulator, programs, {
  mountpoint = MOUNTPOINT, transfer = TRANSFER
} = {}) {
  const asked = [...new Set(programs)].filter((name) => PROGRAM_NAME.test(name));
  if (!asked.length) return [];
  const text = await scriptOutput(run, emulator, PROGRAMS_SCRIPT, [mountpoint, ...asked], {
    input: new TextEncoder().encode(PROGRAMS_INNER), transfer
  });
  const wanted = new Set(asked);
  const found = [];
  for (const line of text.split("\n")) {
    const [program, path, script, interpreter, flag] = line.split("\t");
    if (!wanted.has(program) || flag === undefined) continue;
    wanted.delete(program);
    found.push({
      program, path: path || null, script: script || null, interpreter: interpreter || null,
      interpreterFound: flag === "1" ? true : flag === "0" ? false : null
    });
  }
  return found;
}

/** A command's name, or an absolute path to one; never an option. */
const PROGRAM_NAME = /^(?:(?:\/[A-Za-z0-9._+-]+)+|[A-Za-z0-9][A-Za-z0-9._+-]*)$/;

/** shellPrograms()'s script, outside the chroot: the one inside arrives on stdin. */
const PROGRAMS_SCRIPT = 'root=$1; shift\nexec chroot "$root" /bin/sh -s "$@"\n';

/**
 * Inside the chroot, one line a name: name, command, script, interpreter and
 * 1/0 for whether the interpreter is there, tab-separated. A builtin answers
 * with its own name and has no #! line to read.
 */
const PROGRAMS_INNER = [
  "set -f",
  'interp() { l=; IFS= read -r l < "$1" 2>/dev/null; case $l in "#!"*) ;; *) return 0;; esac',
  '  set -- ${l#??}',
  '  case $1 in */env) shift; while [ -n "$1" ] && [ "${1#-}" != "$1" ]; do shift; done;; esac',
  '  printf %s "$1"; }',
  'has() { case $1 in */*) [ -x "$1" ];; *) command -v "$1" >/dev/null 2>&1;; esac; }',
  "d=$(kpsewhich -var-value TEXMFDIST 2>/dev/null)",
  'for p in "$@"; do',
  '  c=$(command -v "$p" 2>/dev/null) || c=',
  "  s=",
  '  if [ -z "$c" ] && [ -n "$d" ]; then',
  '    s=$(find "$d/scripts" -type f \\( -name "$p" -o -name "$p.*" \\) 2>/dev/null | head -n 1); fi',
  "  i=",
  '  case ${c:-$s} in /*) i=$(interp "${c:-$s}");; esac',
  '  f=; if [ -n "$i" ]; then if has "$i"; then f=1; else f=0; fi; fi',
  "  printf '%s\\t%s\\t%s\\t%s\\t%s\\n' \"$p\" \"$c\" \"$s\" \"$i\" \"$f\"",
  "done",
  ""
].join("\n");

/** A TeX file's name and nothing more: a word, a dot, an extension. */
const TREE_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*\.[A-Za-z0-9]+$/;

/**
 * treeFiles()'s script, outside the chroot: kpsewhich runs inside it (where
 * the distribution and its texmf.cnf are), as the engine that asks would look
 * the names up -- its program name picks the search path, and XeLaTeX's
 * reaches tex/xelatex/, which pdflatex's does not; its paths are absolute
 * there, so they are made relative to the disk for the outer tar, which reads
 * them from the disk's own mount.
 */
const TREE_SCRIPT = [
  'root=$1; names=$2; paths=$3; out=$4; prog=$5; whole=$6',
  `chroot "$root" /bin/sh -c "exec xargs kpsewhich -progname=$prog" < "$names" 2>/dev/null | sed 's|^/||' > "$paths"`,
  // A file found in its package's own directory (tex/<format>/<package>/)
  // brings that directory with it, after the files kpsewhich chose, so the
  // first copy of a name in the archive is still kpsewhich's.
  'if [ "$whole" = 1 ]; then',
  "  sed -n 's#^\\(.*/tex/[^/]*/[^/]*\\)/.*#\\1#p' \"$paths\" | sort -u | while read -r d; do",
  '    (cd "$root" && find "$d" -type f)',
  '  done >> "$paths"',
  "fi",
  'tar -c --no-recursion -f "$out" -C "$root" -T "$paths" 2>/dev/null',
  "true",
  ""
].join("\n");

/**
 * Read a file back off the disk.
 *
 * @returns {Promise<Uint8Array>}
 * @throws {MountError} with reason MISSING when the file is not there
 */
export async function read(run, emulator, {
  path, mountpoint = MOUNTPOINT, transfer = TRANSFER
} = {}) {
  safePath(path);
  const source = `${mountpoint}/${PROJECT_DIR}/${path}`;
  const share = shareName("out");

  const present = await rc(run, `test -f ${quote(source)}`);
  if (!present.ok) {
    throw new MountError(MISSING, `${path} is not in the project.`, present.output);
  }

  const copied = await rc(run, `cp ${quote(source)} ${quote(`${transfer}/${share}`)} 2>&1`);
  if (!copied.ok) {
    throw new MountError(UNKNOWN, `copying ${path} onto the share failed.`, copied.output);
  }
  try {
    return await readBack(emulator, share);
  } finally {
    await dropShare(run, emulator, share, transfer);
  }
}

/**
 * Read a file the machine owns outside the project, named relative to the disk.
 *
 * The package repository's owner map lives at a disk path, not a project one,
 * and it is what turns a missing LaTeX file into a package name. The path is
 * the caller's own, not a user's, so only escaping the disk is refused.
 *
 * @returns {Promise<Uint8Array>}
 * @throws {MountError} with reason MISSING when the file is not there
 */
export async function readDiskFile(run, emulator, {
  path, mountpoint = MOUNTPOINT, transfer = TRANSFER
} = {}) {
  safeDiskPath(path);
  const source = `${mountpoint}/${path}`;
  const share = shareName("out");

  const present = await rc(run, `test -f ${quote(source)}`);
  if (!present.ok) {
    throw new MountError(MISSING, `${path} is not on the disk.`, present.output);
  }

  const copied = await rc(run, `cp ${quote(source)} ${quote(`${transfer}/${share}`)} 2>&1`);
  if (!copied.ok) {
    throw new MountError(UNKNOWN, `copying ${path} onto the share failed.`, copied.output);
  }
  try {
    return await readBack(emulator, share);
  } finally {
    await dropShare(run, emulator, share, transfer);
  }
}

/**
 * Put a file the machine owns outside the project on the disk, named
 * relative to the disk: the writing side of readDiskFile(), in one command,
 * as write() is for a project file.
 *
 * @returns {Promise<{path: string, bytes: number}>}
 */
export async function writeDiskFile(run, emulator, {
  path, bytes, mountpoint = MOUNTPOINT, transfer = TRANSFER
} = {}) {
  safeDiskPath(path);
  if (!(bytes instanceof Uint8Array)) throw new Error("bytes must be a Uint8Array");
  const share = shareName("in");
  const target = `${mountpoint}/${path}`;
  const dir = target.slice(0, target.lastIndexOf("/"));

  await emulator.create_file(share, bytes);
  try {
    const { ok, output } = await rc(
      run, `mkdir -p ${quote(dir)} && cp ${quote(`${transfer}/${share}`)} ${quote(target)} 2>&1`
    );
    if (!ok) {
      throw new MountError(UNKNOWN, `writing ${path} onto the disk failed.`, output);
    }
  } finally {
    await dropShare(run, emulator, share, transfer);
  }
  return { path, bytes: bytes.length };
}

/**
 * Reject a disk path that would leave the disk. The path is the caller's
 * own, not a user's, so only escaping the disk is refused -- and a control
 * character, which would end the one console line a command travels as.
 */
function safeDiskPath(path) {
  if (!path || typeof path !== "string") throw new Error("a disk path is required");
  if (path.startsWith("/") || path.split("/").includes("..")) {
    throw new Error(`${JSON.stringify(path)} is absolute or climbs out of the disk`);
  }
  if (/[\u0000-\u001f\u007f]/.test(path)) {
    throw new Error(`${JSON.stringify(path)} contains a control character; a guest command is one console line and cannot carry one`);
  }
  return path;
}

/** Read a file that may not exist, as null rather than an error. */
export async function maybeRead(run, emulator, options) {
  try {
    return await read(run, emulator, options);
  } catch (err) {
    if (err instanceof MountError && err.reason === MISSING) return null;
    throw err;
  }
}

/**
 * Every file in the project, as paths relative to it.
 *
 * The listing goes through the share for the same reason a log does: a project
 * with thirty files prints more than the console's tail window holds, and a
 * truncated listing looks exactly like a short one.
 *
 * @returns {Promise<string[]>}
 */
export async function list(run, emulator, {
  mountpoint = MOUNTPOINT, transfer = TRANSFER
} = {}) {
  const root = `${mountpoint}/${PROJECT_DIR}`;
  const share = shareName("ls");

  const { ok, output } = await findOrMake(run, root, `find ${quote(root)} -type f > ${quote(`${transfer}/${share}`)} 2>&1`);
  if (!ok) {
    await dropShare(run, emulator, share, transfer);
    throw new MountError(UNKNOWN, `listing the project failed.`, output);
  }

  try {
    const bytes = await readBack(emulator, share);
    return new TextDecoder().decode(bytes)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => line.startsWith(`${root}/`) ? line.slice(root.length + 1) : line)
      .sort();
  } finally {
    await dropShare(run, emulator, share, transfer);
  }
}

/**
 * The commands whose lines say what a source imports or which font it names:
 * what texImports and texFonts in src/tex/packages.js read. A line, not a
 * command: the scan below is grep, and what matters is that the line comes back.
 */
const IMPORT_LINE = "\\\\(usepackage|RequirePackage|documentclass|setmainfont|setsansfont|" +
  "setmonofont|setmathfont|newfontfamily|newfontface|fontspec|ExecuteBibliographyOptions)";

/**
 * Every line in the project's sources -- .tex, .sty and .cls, at any depth --
 * that imports a package or names a font, as one text.
 *
 * The compile chain plans its installs from these before the first pass. The
 * main document alone was not enough: a \usepackage in an \input chapter, or
 * a class the project ships that loads more, was only found when a pass died
 * on it, and in nonstop mode TeX stops at the first missing file, so each one
 * cost a failed pass and the third was past the retry limit. One guest
 * command and one share read, whatever the project's size; a line a command
 * spills past is still read in full from the main document by the caller.
 *
 * A head start, never the authority: any failure returns "" and the log loop
 * finds what is missing as before.
 *
 * @returns {Promise<string>}
 */
export async function importLines(run, emulator, {
  mountpoint = MOUNTPOINT, transfer = TRANSFER
} = {}) {
  const root = `${mountpoint}/${PROJECT_DIR}`;
  const share = shareName("imports");
  try {
    // grep exits 1 when nothing matches; the status is not the answer, the
    // share file is, so the line ends in `:` and an empty file means none.
    await rc(
      run,
      `find ${quote(root)} -type f \\( -name '*.tex' -o -name '*.sty' -o -name '*.cls' \\) ` +
      `-exec grep -hE ${quote(IMPORT_LINE)} {} + > ${quote(`${transfer}/${share}`)} 2>/dev/null; :`
    );
    return new TextDecoder().decode(await readBack(emulator, share));
  } catch {
    return "";
  } finally {
    await dropShare(run, emulator, share, transfer).catch(() => {});
  }
}

/** Delete a project file. */
export async function remove(run, { path, mountpoint = MOUNTPOINT } = {}) {
  safePath(path);
  const { ok, output } = await rc(run, `rm -f ${quote(`${mountpoint}/${PROJECT_DIR}/${path}`)} 2>&1`);
  if (!ok) throw new MountError(UNKNOWN, `deleting ${path} failed.`, output);
  return { path };
}

/**
 * Every project file with a signature that changes when the file does: its
 * size and its modification time to the nanosecond.
 *
 * The browser only knows about writes it made itself. A compile writes
 * xref-*.tex and pdfa.xmpi, and the terminal can `mv`, `sed -i` or generate
 * anything; none of that passed through the editor, so none of it reached the
 * project lane. Comparing two scans names what changed between them. Busybox
 * `find -newer` was the cheaper probe and was rejected: it compares whole
 * seconds, so a file written in the stamp's own second is never "newer".
 * Busybox stat's %y carries nanoseconds (measured against the guest's own
 * busybox 1.35.0). One `find -exec stat {} +` and one share read, whatever
 * the project's size.
 *
 * @returns {Promise<Map<string, string>>} path -> signature
 */
export async function scan(run, emulator, {
  mountpoint = MOUNTPOINT, transfer = TRANSFER
} = {}) {
  const root = `${mountpoint}/${PROJECT_DIR}`;
  const share = shareName("scan");

  const { ok, output } = await findOrMake(
    run, root,
    `find ${quote(root)} -type f -exec stat -c '%s %y %n' {} + > ${quote(`${transfer}/${share}`)} 2>&1`
  );
  if (!ok) {
    await dropShare(run, emulator, share, transfer);
    throw new MountError(UNKNOWN, `scanning the project failed.`, output);
  }
  try {
    return parseScan(new TextDecoder().decode(await readBack(emulator, share)), root);
  } finally {
    await dropShare(run, emulator, share, transfer);
  }
}

/**
 * A listing of the project, asked once: the project directory is on every
 * disk but a blank one at its first look, and a `mkdir -p` before each
 * listing was a guest command of its own -- two round trips a scan and a
 * list, where each is one on the boot's path, after every compile and file
 * operation, and in every WASM compile. A find that fails is asked again
 * once the directory is made; whatever it wrote into the share is replaced.
 */
async function findOrMake(run, root, find) {
  const first = await rc(run, find);
  if (first.ok) return first;
  return rc(run, `mkdir -p ${quote(root)} && ${find}`);
}

/** What readProject() last read off each emulator's disk: path -> {signature, bytes}. */
const projectCache = new WeakMap();

/**
 * Every project file's bytes, for an engine that compiles in the tab.
 *
 * The WASM lanes hand the engine the whole project on every compile, and each
 * read() is a test -f and a cp -- two guest round trips a file, so a project
 * of forty files spent about three seconds crossing the share before the
 * engine started, for files that were mostly the same as last time. This
 * lists through scan() instead of list() (the same two round trips, with a
 * signature per file) and reads only the files whose size or nanosecond
 * mtime moved since the last call on this emulator; the rest come from
 * memory. An edit, a terminal command and a compile's own writes all change
 * the mtime. A rewrite that keeps both -- `touch -r`, `cp -p` onto a file of
 * the same size -- is not seen, the same trade make and latexmk accept. The
 * cache is keyed by the emulator, so another machine never sees this one's
 * bytes, and both WASM lanes share it.
 *
 * The files that did move come back together, as one archive (readMany()),
 * not one read() each: a session's first WASM compile reads the whole
 * project, two round trips a file that way -- the ~3 s for forty files
 * above, which this cache only spared later compiles. A file the scan
 * listed and the read no longer finds was deleted in between, and is left
 * out as the next scan would leave it out, where a read() of it threw.
 *
 * @param {Function} run the guest runner
 * @param {Object} emulator the 9p side
 * @param {Object} [options]
 * @param {(path: string) => boolean} [options.skip] paths listed but not read
 * @returns {Promise<{paths: string[], files: Map<string, Uint8Array>, read: number}>}
 *   every listed path (sorted), the bytes of those not skipped, and how many
 *   of them crossed the share this time
 */
export async function readProject(run, emulator, {
  skip = () => false, mountpoint = MOUNTPOINT, transfer = TRANSFER
} = {}) {
  const signatures = await scan(run, emulator, { mountpoint, transfer });
  const cached = projectCache.get(emulator) || new Map();
  const current = (path) => {
    const hit = cached.get(path);
    return hit && hit.signature === signatures.get(path) ? hit.bytes : null;
  };
  const stale = [...signatures.keys()].filter((path) => !skip(path) && !current(path));
  const fetched = stale.length ? await readMany(run, emulator, stale, { mountpoint, transfer }) : new Map();
  const paths = [...signatures.keys()].filter((path) => skip(path) || current(path) || fetched.has(path)).sort();
  const next = new Map();
  const files = new Map();
  for (const path of paths) {
    if (skip(path)) continue;
    const bytes = current(path) || fetched.get(path);
    next.set(path, { signature: signatures.get(path), bytes });
    files.set(path, bytes);
  }
  // Only what is listed now survives: a deleted file's bytes go with it.
  projectCache.set(emulator, next);
  return { paths, files, read: fetched.size };
}

/**
 * `<size> <date> <time> <zone> <path>` lines as path -> signature. The path
 * is last so spaces inside it survive; control characters cannot be in it
 * (safePath refuses them), so a line is a file.
 */
export function parseScan(text, root) {
  const files = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^(\d+) (\S+ \S+ \S+) (.+)$/);
    if (!match || !match[3].startsWith(`${root}/`)) continue;
    files.set(match[3].slice(root.length + 1), `${match[1]} ${match[2]}`);
  }
  return files;
}

/** Create an empty project file, refusing one that exists. */
export async function create(run, { path, mountpoint = MOUNTPOINT } = {}) {
  safePath(path);
  const target = `${mountpoint}/${PROJECT_DIR}/${path}`;
  const dir = target.slice(0, target.lastIndexOf("/"));
  // touch, not a share copy: v86 keeps no data buffer for an empty file, and
  // an empty create_file is the case read_file reports as missing.
  const { ok, output } = await rc(
    run, `test ! -e ${quote(target)} && mkdir -p ${quote(dir)} && touch ${quote(target)} 2>&1`
  );
  if (!ok) throw new MountError(UNKNOWN, `${path} exists already or could not be created.`, output);
  return { path };
}

/**
 * Move a project file or folder. The target must not exist: mv onto an
 * existing directory moves *into* it, and onto a file replaces it, and
 * neither is what renaming means.
 */
export async function rename(run, { from, to, mountpoint = MOUNTPOINT } = {}) {
  safePath(from);
  safePath(to);
  if (from === to) return { from, to };
  const base = `${mountpoint}/${PROJECT_DIR}`;
  const target = `${base}/${to}`;
  const dir = target.slice(0, target.lastIndexOf("/"));
  const { ok, output } = await rc(
    run,
    `test -e ${quote(`${base}/${from}`)} && test ! -e ${quote(target)} && ` +
    `mkdir -p ${quote(dir)} && mv ${quote(`${base}/${from}`)} ${quote(target)} 2>&1`
  );
  if (!ok) throw new MountError(UNKNOWN, `renaming ${from} to ${to} failed: is ${to} taken?`, output);
  return { from, to };
}

/** Delete a project folder and everything under it. */
export async function removeDir(run, { path, mountpoint = MOUNTPOINT } = {}) {
  safePath(path);
  // safePath already refuses "", "/" and "..": a bare "." would be the project.
  if (path.replace(/\/+$/, "") === "." || path.split("/").every((p) => p === "." || p === "")) {
    throw new Error("the project itself cannot be deleted");
  }
  const { ok, output } = await rc(run, `rm -rf ${quote(`${mountpoint}/${PROJECT_DIR}/${path}`)} 2>&1`);
  if (!ok) throw new MountError(UNKNOWN, `deleting ${path}/ failed.`, output);
  return { path };
}
