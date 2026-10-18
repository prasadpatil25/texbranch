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
    await rc(run, `rm -f ${quote(`${transfer}/${share}`)}`);
  }
  return { path, bytes: bytes.length };
}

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
    await rc(run, `rm -f ${quote(`${transfer}/${share}`)}`);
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
  if (!path || typeof path !== "string") throw new Error("a disk path is required");
  if (path.startsWith("/") || path.split("/").includes("..")) {
    throw new Error(`${JSON.stringify(path)} is absolute or climbs out of the disk`);
  }
  if (/[\u0000-\u001f\u007f]/.test(path)) {
    throw new Error(`${JSON.stringify(path)} contains a control character; a guest command is one console line and cannot carry one`);
  }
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
    await rc(run, `rm -f ${quote(`${transfer}/${share}`)}`);
  }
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

  await rc(run, `mkdir -p ${quote(root)}`);
  const { ok, output } = await rc(run, `find ${quote(root)} -type f > ${quote(`${transfer}/${share}`)} 2>&1`);
  if (!ok) {
    await rc(run, `rm -f ${quote(`${transfer}/${share}`)}`);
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
    await rc(run, `rm -f ${quote(`${transfer}/${share}`)}`);
  }
}

/** Delete a project file. */
export async function remove(run, { path, mountpoint = MOUNTPOINT } = {}) {
  safePath(path);
  const { ok, output } = await rc(run, `rm -f ${quote(`${mountpoint}/${PROJECT_DIR}/${path}`)} 2>&1`);
  if (!ok) throw new MountError(UNKNOWN, `deleting ${path} failed.`, output);
  return { path };
}
