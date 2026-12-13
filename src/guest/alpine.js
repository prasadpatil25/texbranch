// Putting a real distribution on the disk.
//
// The guest that boots from the CD is Buildroot with uClibc. It has no package
// manager, and it cannot acquire a useful one: nothing in any mainstream
// repository is built against uClibc. Copying an apk binary onto it would
// produce a working package manager with no installable packages.
//
// So the distribution goes on the disk instead. An Alpine minirootfs is musl
// based and ships apk, and once it is unpacked onto the disk a chroot into it is
// a real Alpine userland. Everything apk writes then lands on the disk, which is
// the thing that syncs to the repository.
//
// That also removes the reason the bind mounts existed. They were scaffolding to
// make a few paths persistent under a root filesystem that was not. With the
// distribution itself on the disk, persistence is the default rather than a
// thing arranged path by path.
//
// No network is involved. The tarball is served from the same static origin as
// the page and injected through the emulator's 9p share, and packages are
// installed from local files the same way.

import { DEVICE, MOUNTPOINT, TRANSFER, MountError, MISSING, UNKNOWN, rc } from "./fs.js";
import { MAX_LINE_BYTES } from "./runner.js";

/** Marker file that says a distribution is unpacked on the disk. */
export const RELEASE = "etc/alpine-release";

/** Mounts a chroot needs before anything inside it will behave. */
const CHROOT_MOUNTS = [
  { type: "proc", source: "proc", target: "proc" },
  { type: "sysfs", source: "sys", target: "sys" },
  { bind: "/dev", target: "dev" }
];

/** Whether a distribution is already unpacked on the disk. */
export async function isInstalled(run, { mountpoint = MOUNTPOINT } = {}) {
  const { ok } = await rc(run, `test -f ${mountpoint}/${RELEASE}`);
  return ok;
}

/** Which release, for a disk that already has one. */
export async function release(run, { mountpoint = MOUNTPOINT } = {}) {
  const { ok, output } = await rc(run, `cat ${mountpoint}/${RELEASE} 2>/dev/null`);
  return ok ? output.split(/\r?\n/).pop().trim() : null;
}

/**
 * Mount the disk and say which release it carries, in one console command,
 * with `before` -- a caller's own preamble, such as setting a restored
 * machine's clock -- in front of it.
 *
 * Right after a saved machine is restored, v86 has compiled none of the
 * guest's code yet, and a command cost 0.2-0.4 s rather than the ~40 ms of a
 * warm one (the smoke test's boot lines: one command for the clock, two for
 * the mount, two for the release and the chroot's mounts, 1.9-2.4 s in all).
 * This is the clock, the mount and the release as one, its release read by
 * the shell's own `read` rather than a `cat`. It answers `mnt:<mountpoint>`
 * once mounted and `rel:<release>` for a distribution, the words in shell
 * variables so the echo cannot answer. Mounted `noatime`, as mount() in
 * fs.js explains.
 *
 * Only the common case is here. A disk that will not mount -- blank and owed
 * a format, already mounted, missing -- answers `mounted: false`, and the
 * caller takes the path that tells those apart (open() in fs.js).
 *
 * @returns {Promise<{mounted: boolean, release: string|null, output: string}>}
 */
export async function openDisk(run, { mountpoint = MOUNTPOINT, device = DEVICE, before = "" } = {}) {
  const file = `${mountpoint}/${RELEASE}`;
  const { output } = await rc(
    run,
    `m=mnt; r=rel; ${before ? `${before}; ` : ""}` +
    `if { [ -d ${mountpoint} ] || mkdir -p ${mountpoint}; } && mount -o noatime ${device} ${mountpoint} 2>&1; ` +
    `then echo "$m:${mountpoint}"; v=; [ -f ${file} ] && read -r v < ${file}; [ -n "$v" ] && echo "$r:$v"; fi`
  );
  const mounted = answerFor(output, mountpoint, ["mnt"]) === "mnt";
  const named = mounted ? String(output).match(/(?:^|\n)rel:(\S+)\s*(?=\n|$)/) : null;
  return { mounted, release: named ? named[1] : null, output: String(output) };
}

/**
 * Unpack a rootfs tarball from the transfer share onto the disk.
 *
 * The outer guest's busybox tar does the work, so the archive has to be one it
 * can read. Alpine ships gzip, which busybox handles.
 *
 * @param {string} options.name filename as it appears in the 9p share
 */
export async function unpack(run, {
  name, mountpoint = MOUNTPOINT, transfer = TRANSFER, timeoutMs = 600000, onStep = () => {}
} = {}) {
  const archive = `${transfer}/${name}`;

  // Refuse to unpack over an existing installation. Overlaying one distribution
  // on another leaves a mixture that neither package manager can reason about.
  // This check comes before the share is even consulted: the disk's state is
  // the fact that decides, and reporting a staging problem first -- on a disk
  // that already has an installation -- would send the caller to fix the wrong
  // thing.
  if (await isInstalled(run, { mountpoint })) {
    const existing = await release(run, { mountpoint });
    throw new MountError(
      UNKNOWN,
      `the disk already carries a distribution (${existing}). Unpacking over it ` +
      `would leave a mixture of two. Format the disk first if that is what you want.`
    );
  }

  const present = await rc(run, `test -f ${archive}`);
  if (!present.ok) {
    throw new MountError(
      MISSING,
      `${name} is not in ${transfer}. The emulator writes it there, and the share ` +
      `is empty again after a reload.`,
      present.output
    );
  }

  onStep({ type: "unpacking", archive, mountpoint });

  // Decompress through gzip rather than asking tar to do it. This image's
  // busybox tar was built without the compression applets, so -z is not an
  // option it has; piping works either way. Redirecting stderr for the group
  // rather than per command matters: putting 2>&1 on gzip alone would fold its
  // error text into the archive stream that tar is reading.
  const extract = `{ gzip -dc ${archive} | tar -x -C ${mountpoint} ; } 2>&1`;
  let extracted = await rc(run, extract, timeoutMs);
  if (!extracted.ok) {
    // One retry. The archive reaches the guest over the 9p share, and a
    // transient short read there aborts tar mid-extract; a second pass reads
    // from the beginning and rewrites every member, so it either completes
    // the tree or fails the same way the first one did. A failure that is
    // worth reporting twice is like that, not a race this hides.
    onStep({ type: "retrying", archive, mountpoint });
    const first = extracted;
    extracted = await rc(run, extract, timeoutMs);
    if (!extracted.ok) {
      // Everything under the mountpoint is a partial extraction: the disk was
      // empty when this ran, the guard above saw to that. Clearing it matters
      // because a truncated archive can leave a distribution marker behind,
      // and the same guard would then refuse the next attempt with nothing
      // partial about it. `rm -rf` on a glob that matches nothing is silent.
      await rc(run, `rm -rf ${mountpoint}/* ${mountpoint}/.[!.]* 2>/dev/null`, timeoutMs);
      const last = String(extracted.output).trim().split(/\r?\n/).pop() || "(no output)";
      throw new MountError(
        UNKNOWN,
        `unpacking ${name} onto the disk failed twice; the second attempt ` +
        `said: ${last}`,
        `--- first attempt ---\n${first.output}\n--- second attempt ---\n${extracted.output}`
      );
    }
  }

  const version = await release(run, { mountpoint });
  if (!version) {
    throw new MountError(
      UNKNOWN,
      `${name} unpacked but left no ${RELEASE}. Is it a rootfs archive?`,
      extracted.output
    );
  }

  onStep({ type: "unpacked", release: version });
  return { release: version, mountpoint };
}

/**
 * Prepare the mounts a chroot needs. Without /proc a package manager cannot
 * read its own environment, and without /dev it cannot write anything.
 *
 * Idempotent, because these stack the same way any other mount does.
 *
 * One console command for all three: each mount was three (is it there,
 * mkdir, mount), nine round trips on a boot and on every compile after a
 * sync, which takes them down. Each target answers with a line --
 * `was:<target>` or `new:<target>`, the words held in variables so the
 * echoed command cannot read as an answer -- and the chain stops at the
 * first mount that fails, which is then the first target without one.
 *
 * And few processes in it: the mount table is read once, into a variable
 * the shell's own `case` looks in, and a directory is made only when it is
 * not there -- the distribution ships all three. Each target cost a `mount |
 * grep` pair and a `mkdir`, nine programs started for the three mounts
 * themselves, and on a machine just restored from its saved state each
 * program's first start is slow (openDisk()).
 *
 * `after` is a command run in the same line once the mounts are tried,
 * whether or not they all went up: the terminal's Shell, let go after a
 * sync, rides here, so nothing another caller sends lands between the
 * remount and it.
 */
export async function prepare(run, { mountpoint = MOUNTPOINT, after = "" } = {}) {
  const targets = CHROOT_MOUNTS.map((spec) => `${mountpoint}/${spec.target}`);
  const steps = CHROOT_MOUNTS.map((spec, i) => {
    const target = targets[i];
    const mount = spec.bind ? `mount --bind ${spec.bind} ${target}` : `mount -t ${spec.type} ${spec.source} ${target}`;
    return `{ case "$pm" in *" ${target} "*) echo "$w:${target}";; ` +
      `*) { [ -d ${target} ] || mkdir -p ${target}; } && ${mount} 2>&1 && echo "$n:${target}";; esac; }`;
  });
  const { output } = await rc(run, `w=was; n=new; pm=$(mount); ${steps.join(" && ")}${after ? `; ${after}` : ""}`);
  const mounted = [];
  for (const target of targets) {
    const answer = answerFor(output, target, ["was", "new"]);
    if (!answer) throw new MountError(UNKNOWN, `preparing ${target} failed.`, output);
    mounted.push({ target, alreadyMounted: answer === "was" });
  }
  return { mounted };
}

/**
 * Take those mounts back down, innermost first. One command, as prepare():
 * each target that was mounted is unmounted and answers `down:<target>`,
 * and one that will not unmount does not stop the others, as before.
 */
export async function release_(run, { mountpoint = MOUNTPOINT } = {}) {
  const targets = [...CHROOT_MOUNTS].reverse().map((spec) => `${mountpoint}/${spec.target}`);
  const steps = targets.map((target) =>
    `{ case "$pm" in *" ${target} "*) umount ${target} 2>&1; echo "$d:${target}";; esac; }`);
  const { output } = await rc(run, `d=down; pm=$(mount); ${steps.join("; ")}`);
  return { released: targets.filter((target) => answerFor(output, target, ["down"])) };
}

/** Which of `words` a command's output answered for `target` on a line of its own, or null. */
function answerFor(output, target, words) {
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = String(output).match(new RegExp(`(?:^|\\n)(${words.join("|")}):${escaped}\\s*(?:\\n|$)`));
  return match ? match[1] : null;
}

/**
 * Run a command inside the distribution on the disk.
 *
 * Single quotes in the command are re-quoted for the shell, so a caller can pass
 * an ordinary command line without thinking about the two levels of shell it
 * passes through.
 *
 * stdin comes from /dev/null, not the console. The console is the channel the
 * command itself arrives on, and a program that reads it -- a bare `latex`,
 * which waits for a filename -- would otherwise hold the console until the
 * caller times out, with everything the caller sends next read as that
 * program's input. Every command here is a one-shot, non-interactive
 * invocation; a read of stdin can only be a mistake, and EOF ends it.
 */
export async function inside(run, command, { mountpoint = MOUNTPOINT, timeoutMs } = {}) {
  return rc(run, chrootLine(command, mountpoint), timeoutMs);
}

/** The console line inside() hands rc() for a command. */
function chrootLine(command, mountpoint) {
  const quoted = command.replace(/'/g, `'\\''`);
  return `chroot ${mountpoint} /bin/sh -c '${quoted}' </dev/null 2>&1`;
}

/** Whether inside() can send a command: its line, rc()'s suffix included, fits the console's. */
function fitsLine(command, mountpoint) {
  return new TextEncoder().encode(`${chrootLine(command, mountpoint)}; echo rc=$?`).length <= MAX_LINE_BYTES;
}

/**
 * Point apk at a local package directory rather than the network.
 *
 * The minirootfs ships remote repository URLs, which cannot resolve here. A
 * local directory of .apk files with an index is what apk reads instead.
 */
export async function useLocalRepository(run, {
  mountpoint = MOUNTPOINT, dir = "/var/cache/packages"
} = {}) {
  await rc(run, `mkdir -p ${mountpoint}${dir}`);
  const { ok, output } = await rc(
    run, `echo '${dir}' > ${mountpoint}/etc/apk/repositories 2>&1`
  );
  if (!ok) {
    throw new MountError(UNKNOWN, `pointing apk at ${dir} failed.`, output);
  }
  return { repositories: dir };
}

/**
 * Install a package from a local .apk file.
 *
 * Offline, so nothing is fetched and nothing is verified against a remote index:
 * --allow-untrusted is what makes a local file installable at all. That is a
 * real reduction in assurance and the caller should know it, which is why it is
 * spelled out here rather than buried in a flag.
 */
export async function addLocal(run, {
  file, mountpoint = MOUNTPOINT, timeoutMs = 300000
} = {}) {
  const result = await inside(
    run, `apk add --allow-untrusted --no-network ${file}`, { mountpoint, timeoutMs }
  );
  if (!result.ok) {
    throw new MountError(UNKNOWN, `apk could not install ${file}.`, result.output);
  }
  return { file, output: result.output };
}

/** Where staged packages live inside the distribution. */
export const CACHE = "/var/cache/packages";

/** Where tlmgr's repository and package containers live. */
export const TL_CACHE = "/var/cache/tlnet";
export const TL_ARCHIVE = "/var/cache/tlnet/archive";

/**
 * Copy a package from the transfer share into the distribution's cache.
 *
 * The same two-step the rootfs took: the browser writes into the 9p share, which
 * is memory and does not survive a reload, and the guest copies from there onto
 * the disk, which does.
 */
export async function stage(run, {
  name, mountpoint = MOUNTPOINT, transfer = TRANSFER, dir = CACHE
} = {}) {
  const present = await rc(run, `test -f ${transfer}/${name}`);
  if (!present.ok) {
    throw new MountError(
      MISSING,
      `${name} is not in ${transfer}. The emulator writes it there, and the share ` +
      `is empty again after a reload.`,
      present.output
    );
  }

  await rc(run, `mkdir -p ${mountpoint}${dir}`);
  const copied = await rc(run, `cp ${transfer}/${name} ${mountpoint}${dir}/${name} 2>&1`);
  if (!copied.ok) {
    throw new MountError(UNKNOWN, `staging ${name} onto the disk failed.`, copied.output);
  }
  return { name, path: `${dir}/${name}`, onDisk: `${mountpoint}${dir}/${name}` };
}

/**
 * Stage a set of packages and install them in one apk invocation.
 *
 * One invocation, not one per file, and that is the whole point. A package with
 * dependencies fails on its own but succeeds when its dependencies are named
 * alongside it, because apk resolves the set it is given. Installing them one at
 * a time would fail on whichever happened to come first.
 *
 * The file names themselves never go on the console. Naming a large selection
 * spelled out is kilobytes of command line, and the guest's console drops the
 * end of a line past ~900 bytes -- the shell then waits forever for a command
 * that was never fully received. So the packages land in a fresh batch
 * directory and a glob hands apk the whole directory; the expansion happens
 * inside the guest, where there is no line to overflow.
 */
export async function installPackages(run, {
  names, mountpoint = MOUNTPOINT, transfer = TRANSFER, dir = CACHE,
  timeoutMs = 600000, onStep = () => {}
} = {}) {
  if (!names || !names.length) throw new Error("no packages given");

  // A fresh subdirectory per install. The glob has to see exactly this
  // selection -- a second install must not pick up the first one's leftovers
  // -- and a failed install keeps its staged files for a retry.
  const batch = `${dir}/${Date.now().toString(36)}`;
  const staged = [];
  for (const name of names) {
    staged.push(await stage(run, { name, mountpoint, transfer, dir: batch }));
    onStep({ type: "staged", name });
  }

  // apk's database records packages, not file names: the package name is the
  // file name without its version. No such file gets installed and drops out
  // of the answer on its own.
  const wanted = names.map((name) => name.replace(/-\d[\w.-]*\.apk$/, ""));
  const before = await installed(run, { names: wanted, mountpoint });
  onStep({ type: "installing", count: staged.length });

  const result = await inside(
    run, `apk add --allow-untrusted --no-network ${batch}/*.apk`, { mountpoint, timeoutMs }
  );
  if (!result.ok) {
    throw new MountError(
      UNKNOWN,
      unmetDependency(result.output)
        ? `apk could not install these: ${unmetDependency(result.output)} is missing. ` +
          `Offline, apk can only use what it is handed, so add that package to the ` +
          `same selection.`
        : `apk could not install ${names.join(", ")}.`,
      result.output
    );
  }

  const after = await installed(run, { names: wanted, mountpoint });
  const added = after.filter((p) => !before.includes(p));
  onStep({ type: "installed", added });

  // The staged copies are overhead once the packages are unpacked: on a disk
  // that syncs, hundreds of megabytes of cache would ride along in every
  // snapshot. Gone on success; kept on failure so a retry need not restage.
  await rc(run, `rm -rf ${mountpoint}${batch}`);

  return { staged: staged.map((s) => s.name), added, output: result.output };
}

/**
 * Install packages from the machine's on-disk repository, by name.
 *
 * The repository is a directory of .apk files the image builder filled, and
 * beside them a repo.json: each package's file name and the packages in the
 * same repository it depends on. There is no APKINDEX -- apk index refuses to
 * index a partial set (most of these packages depend on the installed
 * database, not on each other) -- so the files are handed to apk by path,
 * with each requested package's in-repository dependencies closed over first.
 * What remains is resolved against the installed database, which on this
 * machine holds the rest of the distribution.
 *
 * One invocation per small batch, like installPackages: a split batch can fail
 * on whichever name comes first, and ten spellings of a
 * texmf-dist-something-2024.0-r5.apk name approach the console's line limit.
 * apk's own scripts are suppressed (--no-scripts) and the one that matters is
 * run by hand: the installed database's trigger regenerates the whole font map
 * database on any change under the TeX tree, an hour of guest time even when
 * nothing shipped a map. mktexlsr always follows an install; updmap-sys only
 * when a map fragment arrived, which repo.json records as `maps`.
 *
 * @param {Map<string, {file: string, deps?: string[], maps?: boolean, mapFiles?: string[]}>} options.repo repo.json, as a Map
 * @returns {Promise<{added: string[], output: string}>} what was not installed before
 */
export async function installFromRepo(run, {
  names, repo, mountpoint = MOUNTPOINT, timeoutMs = 1800000, maxPerCall = 10
} = {}) {
  if (!names || !names.length) throw new Error("no packages given");
  if (!(repo instanceof Map) || !repo.size) throw new Error("no repository index given");

  // The closure: an entry's deps name packages in the same repository, and
  // asking for one package means asking for what it needs to install at all.
  const wanted = [];
  const seen = new Set();
  const queue = [...names];
  while (queue.length) {
    const name = queue.shift();
    if (seen.has(name)) continue;
    if (!/^[a-z0-9][a-z0-9+._-]*$/.test(name)) {
      throw new Error(`${JSON.stringify(name)} is not a package name`);
    }
    const entry = repo.get(name);
    if (!entry) throw new Error(`${name} is not in this machine's repository`);
    seen.add(name);
    wanted.push(name);
    for (const dep of entry.deps || []) queue.push(dep);
  }

  const before = await installed(run, { names: wanted, mountpoint });
  let output = "";
  for (let at = 0; at < wanted.length; at += maxPerCall) {
    const batch = wanted.slice(at, at + maxPerCall);
    const files = batch.map((name) => `${CACHE}/${repo.get(name).file}`).join(" ");
    const result = await inside(
      run, `apk add --allow-untrusted --no-network --no-scripts ${files}`,
      { mountpoint, timeoutMs }
    );
    output += result.output;
    if (!result.ok) {
      throw new MountError(UNKNOWN, `apk could not install ${batch.join(", ")}.`, result.output);
    }
  }

  // What apk's own trigger would have done, done by hand and only as needed:
  // mktexlsr is what new .sty and .ldf files need; the map database gets a
  // fast path when the package's fragments are known.
  const refresh = await inside(run, "mktexlsr", { mountpoint, timeoutMs: 900000 });
  output += refresh.output;
  if (!refresh.ok) {
    throw new MountError(UNKNOWN, "mktexlsr after the install failed.", refresh.output);
  }

  // The installed texmf database's trigger regenerates the entire font map
  // database unconditionally, an hour of guest time even when the package has
  // no maps to contribute. Installing fontsextra is what the fallback below
  // is for; a package like fontawesome5 ships one small fragment, and
  // regenerating every map on the disk to register it is an hour spent to
  // reproduce, byte for byte, maps that are already there. The fast path
  // appends the fragment to the live pdftex.map (after a marker, so a second
  // install is a no-op) and records its Map line in updmap.cfg if absent --
  // so a later updmap-sys run, whose output is what the append decorates,
  // regenerates it correctly all the same. It is deliberately narrow:
  // pdftex.map is the map file the PDF and Type 1 paths read from, which is
  // every engine's path except the OpenType ones -- XeTeX resolves those
  // fonts through fontconfig, which needs no map entry, and a package that
  // ships one (like lato) can carry both a .ttf set and a now-unnecessary
  // .map fragment without harm. When any lookup the script needs fails, it
  // says so and the full rebuild runs instead.
  const withMaps = wanted.filter((name) => repo.get(name).maps);
  if (withMaps.length) {
    const mapFiles = withMaps.flatMap((name) => repo.get(name).mapFiles || []);
    const registered = mapFiles.length
      ? await registerMapFiles(run, mapFiles, { mountpoint })
      : { ok: false, output: "" };
    output += registered.output;
    if (!registered.ok) {
      const maps = await inside(
        run, "yes 2>/dev/null | updmap-sys --syncwithtrees && updmap-sys", { mountpoint, timeoutMs: 5400000 }
      );
      output += maps.output;
      if (!maps.ok) {
        throw new MountError(UNKNOWN, "updmap-sys after the install failed.", maps.output);
      }
    }
  }

  const after = await installed(run, { names: wanted, mountpoint });
  const added = after.filter((p) => !before.includes(p));
  return { added, output };
}

/**
 * Install packages with the official TeX Live manager.
 *
 * The machine's TeX tree is Alpine's, but it carries the tlmgr script, the
 * TeXLive Perl modules and a generated local tlpdb; /var/cache/tlnet holds
 * the repository tlpdb, its checksum and the package containers. tlmgr is
 * therefore the same program a TeX Live installation runs, reading the same
 * official archive, with no network and no second package database.
 *
 * Two flags are load-bearing. --no-depends-at-all keeps tlmgr from pulling
 * the .ARCH binary packages (the machine's engines are Alpine's musl builds,
 * not TL's glibc ones); the caller closes over the dependencies in repo.json
 * instead. --no-execute-actions suppresses the package's addMap hooks and
 * tlmgr's own updmap run: a fresh map database on this emulator is an hour,
 * while appending the new fragment is seconds. mktexlsr and the map fast
 * path are then done here, the same way installFromRepo does them.
 *
 * @param {Map<string, {file: string, deps?: string[], tl?: boolean, maps?: boolean, mapFiles?: string[]}>} options.repo repo.json, as a Map
 * @param {(missing: string[]) => Promise<void>} [options.beforeInstall] called
 *   with exactly the packages tlmgr is about to install, once the installed
 *   ones are known: where the caller makes sure their containers are on the
 *   disk, so nothing is fetched for a package that is already there
 * @returns {Promise<{added: string[], present: string[], output: string}>} what
 *   was installed now, and what the machine's TeX Live database already held --
 *   neither installed again nor followed by mktexlsr
 */
export async function installFromTl(run, {
  names, repo, mountpoint = MOUNTPOINT, timeoutMs = 1800000, maxPerCall = 10,
  beforeInstall = null
} = {}) {
  if (!names || !names.length) throw new Error("no packages given");
  if (!(repo instanceof Map) || !repo.size) throw new Error("no repository index given");

  const wanted = [];
  const seen = new Set();
  const queue = [...names];
  while (queue.length) {
    const name = queue.shift();
    if (seen.has(name)) continue;
    if (!/^[a-z0-9][a-z0-9+._-]*$/.test(name)) {
      throw new Error(`${JSON.stringify(name)} is not a package name`);
    }
    const entry = repo.get(name);
    if (!entry) throw new Error(`${name} is not in this machine's repository`);
    if (!entry.tl) throw new Error(`${name} is not a TeX Live package`);
    seen.add(name);
    wanted.push(name);
    for (const dep of entry.deps || []) queue.push(dep);
  }

  // What the machine's TeX Live database already holds is not installed again.
  // The owner map keeps naming a package after it has landed, so without this
  // every compile of a document importing one reran tlmgr and mktexlsr for
  // nothing: measured on the TeX image, 63 s to be told "package already
  // present: fontawesome5", after a first install of 96 s.
  const present = new Set(await installedTl(run, { names: wanted, mountpoint }));
  const missing = wanted.filter((name) => !present.has(name));
  if (!missing.length) return { added: [], present: [...present], output: "" };
  if (beforeInstall) await beforeInstall(missing);

  let output = "";
  for (let at = 0; at < missing.length; at += maxPerCall) {
    const batch = missing.slice(at, at + maxPerCall);
    // Alpine's texlive package has tlmgr but not installer/config.guess, which
    // tlmgr runs before an action to name the platform. A normal TL install
    // gets it from install-tl; this machine has one platform and the local
    // tlpdb already names it. Older images do not carry the file, so the
    // install creates it when absent rather than making the image layout a
    // prerequisite for tlmgr working.
    const result = await inside(
      run,
      "export PATH=/usr/share/bin/i386-linux:/usr/bin:/bin; " +
      "test -x /usr/share/tlpkg/installer/config.guess || " +
      "{ mkdir -p /usr/share/tlpkg/installer && " +
      "printf '#!/bin/sh\\necho i386-pc-linux-gnu\\n' > /usr/share/tlpkg/installer/config.guess && " +
      "chmod +x /usr/share/tlpkg/installer/config.guess; }; " +
      "/usr/share/bin/i386-linux/tlmgr --no-execute-actions install " +
      `--repository ${TL_CACHE} --no-depends-at-all ${batch.join(" ")}`,
      { mountpoint, timeoutMs }
    );
    output += result.output;
    if (!result.ok) {
      throw new MountError(UNKNOWN, `tlmgr could not install ${batch.join(", ")}.`, result.output);
    }
  }

  const refresh = await inside(
    run, "export PATH=/usr/share/bin/i386-linux:/usr/bin:/bin; mktexlsr",
    { mountpoint, timeoutMs: 900000 }
  );
  output += refresh.output;
  if (!refresh.ok) {
    throw new MountError(UNKNOWN, "mktexlsr after the install failed.", refresh.output);
  }

  const withMaps = missing.filter((name) => repo.get(name).maps);
  if (withMaps.length) {
    const mapFiles = withMaps.flatMap((name) => repo.get(name).mapFiles || []);
    const registered = mapFiles.length
      ? await registerMapFiles(run, mapFiles, { mountpoint })
      : { ok: false, output: "" };
    output += registered.output;
    if (!registered.ok) {
      const maps = await inside(
        run, "yes 2>/dev/null | updmap-sys --syncwithtrees && updmap-sys", { mountpoint, timeoutMs: 5400000 }
      );
      output += maps.output;
      if (!maps.ok) {
        throw new MountError(UNKNOWN, "updmap-sys after the install failed.", maps.output);
      }
    }
  }

  return { added: missing, present: [...present], output };
}

/**
 * Register the TeX tree's fonts with fontconfig.
 *
 * XeTeX resolves a font a document names -- \setmainfont{Lato} -- through
 * fontconfig, and fontconfig does not look inside a TeX tree on its own.
 * Alpine's texlive package ships nothing that says it should: Debian's ships
 * /etc/fonts/conf.d/09-texlive.conf, Alpine's trigger only runs mktexlsr,
 * updmap and fmtutil. So a machine can have a font package installed and the
 * engine still report the document asked for a font it does not have -- the
 * run that prompted this file, a xelatex compile of a document setting Lato,
 * ended in mktextfm trying to build Lato.tfm from METAFONT sources that do
 * not exist. This writes Debian's configuration: the two directories a TeX
 * Live font tree keeps fonts in. Written before the first OpenType compile,
 * idempotently; fontconfig scans a directory it has no cache for on the
 * lookup that needs it and rescans one whose cache predates the directory,
 * so a font package installed after this needs no fc-cache.
 */
export async function ensureTexmfFontconfig(run, { mountpoint = MOUNTPOINT } = {}) {
  const lines = [
    '<?xml version="1.0"?>',
    '<!DOCTYPE fontconfig SYSTEM "fonts.dtd">',
    "<fontconfig>",
    "<dir>/usr/share/texmf-dist/fonts/opentype</dir>",
    "<dir>/usr/share/texmf-dist/fonts/truetype</dir>",
    "</fontconfig>"
  ];
  // Written only when absent: the image builder bakes this file (and the
  // caches fc-cache builds from it), and rewriting identical bytes on every
  // session's first XeLaTeX compile dirtied a block for the next sync.
  const conf = "/etc/fonts/conf.d/09-texlive.conf";
  const result = await inside(
    run,
    `grep -qF '${lines[3]}' ${conf} 2>/dev/null || ` +
    "{ mkdir -p /etc/fonts/conf.d && printf '%s\\n' " +
    lines.map((line) => `'${line}'`).join(" ") +
    ` > ${conf}; }`,
    { mountpoint }
  );
  if (!result.ok) {
    throw new MountError(
      UNKNOWN, "registering the TeX font tree with fontconfig failed.", result.output
    );
  }
  return { conf: "/etc/fonts/conf.d/09-texlive.conf" };
}

/** The chroot directory the warm-up runs in, under a tmpfs of its own. */
const WARM_DIR = "run";

/**
 * Run an engine once, on a one-line document, so the first compile a user
 * asks for is not the engine's first run in this machine.
 *
 * Measured on the TeX image, a cold pass of the starter document took 2-2.5
 * times a warm one (4.1-7.1 s against 1.7-3.0 s, the host's load moving
 * both), and almost none of the difference is the disk: with every chunk the
 * pass reads already in v86's cache it was still 7.1 s against 3.0 s, and
 * reading its inputs with `cat` beforehand bought under a second. What is
 * cold is execution -- the emulator compiles hot guest code as it first runs,
 * and the guest faults the engine in -- so only running the engine warms it.
 *
 * Nothing it writes reaches the disk: the document and its outputs live in a
 * tmpfs mounted over the chroot's /run for the length of the run, taken down
 * afterwards even when the run fails or is interrupted. A machine with no
 * /run (none has been seen) is not warmed. `cleanup` is the runner the mount
 * and unmount use: a caller that makes the run itself stoppable passes its
 * plain runner here, so a Stop cannot also stop the unmount.
 *
 * @returns {Promise<{ran: boolean, code?: number, ms?: number}>}
 */
export async function warmEngine(run, {
  mountpoint = MOUNTPOINT, command = "pdflatex -interaction=nonstopmode -synctex=1",
  timeoutMs = 300000, cleanup = run
} = {}) {
  const target = `${mountpoint}/${WARM_DIR}`;
  const mounted = await rc(cleanup, `test -d ${target} && mount -t tmpfs -o size=32m tmpfs ${target} 2>&1`);
  if (!mounted.ok) return { ran: false };
  const started = Date.now();
  try {
    // printf's %s prints its arguments as they are, backslashes included,
    // which is what lets a LaTeX document ride a shell line.
    const result = await inside(
      run,
      `cd /${WARM_DIR} && printf '%s\\n' '\\documentclass{article}' '\\begin{document}' ` +
      `'Hello, paper.' '\\end{document}' > warm.tex && ${command} warm.tex > /dev/null`,
      { mountpoint, timeoutMs }
    );
    return { ran: true, code: result.code, ms: Date.now() - started };
  } finally {
    await rc(cleanup, `umount ${target} 2>&1`);
  }
}

/** What the map-registering script prints when it wants the full rebuild. */
const NEEDS_UPDMAP = "needs-updmap";

/**
 * The script that registers map fragments without regenerating the database:
 * resolve the live pdftex.map and updmap.cfg, then for each fragment -- given
 * as its path inside the guest, verified to exist -- record its Map line in
 * the config if it is not there, and append the fragment to pdftex.map once,
 * behind a marker line. Any lookup that fails prints the marker and stops
 * with exit 9, which is what the caller tests instead of the output: the
 * console echoes the command itself, marker text included, whenever the
 * output is long enough that the echo cannot be told apart from it. A write
 * that fails stops it with exit 1, which the caller treats the same way.
 *
 * Each path is spelled once, in a loop. The script used to spell it three
 * times, all fragments on one line, and the line outgrew the console's: the
 * Inria poster's fontawesome7 and MnSymbol came to 1013 bytes, the runner
 * refused the command after tlmgr had installed both, and the install
 * failed with the packages on the disk and their maps unregistered -- which
 * no later compile repaired, since the tlpdb then held them.
 *
 * @param {string[]} paths guest paths without the leading slash, as repo.json
 *   records them
 */
function registerMaps(paths) {
  const stop = `{ echo ${NEEDS_UPDMAP}; exit 9; }`;
  return [
    `pd=$(kpsewhich pdftex.map) || ${stop}`,
    `cfg=$(kpsewhich updmap.cfg) || ${stop}`,
    `for p in ${paths.join(" ")}; do f="/$p"; b="\${p##*/}"; test -r "$f" || ${stop}`,
    `grep -qxF "Map $b" "$cfg" || echo "Map $b" >> "$cfg" || exit 1`,
    `grep -qF "% tex-repo: $p" "$pd" || { echo "% tex-repo: $p"; cat "$f"; } >> "$pd" || exit 1; done`
  ].join("; ");
}

/**
 * Register map fragments in place (registerMaps), in as few console commands
 * as fit the line: as many paths to a command as its line holds, so seven or
 * so TeX Live map paths ride one command and more ride several. A path the
 * loop cannot carry unquoted, or one too long for a command of its own,
 * answers not ok without running anything, and the caller rebuilds the map
 * database instead -- as it does when a command finds a lookup failing.
 *
 * @param {string[]} paths guest paths without the leading slash
 * @returns {Promise<{ok: boolean, output: string}>}
 */
export async function registerMapFiles(run, paths, { mountpoint = MOUNTPOINT, timeoutMs = 300000 } = {}) {
  if (!paths.length || !paths.every((path) => /^[A-Za-z0-9][A-Za-z0-9+._\/-]*$/.test(path))) {
    return { ok: false, output: "" };
  }
  const batches = [];
  for (const path of [...new Set(paths)]) {
    const last = batches.at(-1);
    if (last && fitsLine(registerMaps([...last, path]), mountpoint)) last.push(path);
    else if (fitsLine(registerMaps([path]), mountpoint)) batches.push([path]);
    else return { ok: false, output: "" };
  }
  let output = "";
  for (const batch of batches) {
    const result = await inside(run, registerMaps(batch), { mountpoint, timeoutMs });
    output += result.output;
    if (!result.ok) return { ok: false, output };
  }
  return { ok: true, output };
}

/** The dependency apk complained about, if that is what went wrong. */
function unmetDependency(output) {
  const match = (output || "").match(/required by:|unable to select packages:\s*([^\n]*)/i);
  if (!match) return null;
  const missing = (output.match(/so:(\S+)|^\s*(\S+)\s+\(no such package\)/im) || [])
    .filter(Boolean).slice(1)[0];
  return missing || null;
}

/**
 * Which of the given packages apk's installed database holds.
 *
 * The database file is grepped rather than `apk info` read: the console keeps
 * only the last 400 characters of what a command printed, and the full
 * package list outgrows that long before TeX is on the disk. Asking about the
 * names in question keeps the answer short however large the database grows;
 * they go in chunks so the pattern stays under the console's line limit.
 *
 * @returns {Promise<string[]>} the names that are installed, in the
 *   database's order
 */
export async function installed(run, { names, mountpoint = MOUNTPOINT } = {}) {
  if (!names || !names.length) throw new Error("no package names given");
  const asked = new Set(names);
  const found = [];
  for (let at = 0; at < names.length; at += 30) {
    const pattern = names.slice(at, at + 30).join("|");
    const result = await inside(
      run, `grep -E "^P:(${pattern})$" /lib/apk/db/installed || true`, { mountpoint }
    );
    for (const line of result.output.split(/\r?\n/)) {
      const match = line.trim().match(/^P:([a-z0-9][a-z0-9+._-]*)$/);
      if (match && asked.has(match[1]) && !found.includes(match[1])) found.push(match[1]);
    }
  }
  return found;
}

/**
 * Which of the given TeX Live containers are already in the machine's
 * repository (TL_ARCHIVE), as a set of file names.
 *
 * The image used to carry all 1548 of them, 1.1 GB of a 2.5 GB disk with
 * about 300 MB left free; it now carries none, and a container is fetched
 * from the app's origin the first time a package needs it, then stays on the
 * disk. This is how an install tells the two apart. One short command per
 * batch: each name that is there comes back as a `has:` marker from a shell
 * variable, so the echoed command cannot read as an answer, and batches are
 * sized for the console's 400-character tail.
 *
 * @returns {Promise<Set<string>>}
 */
export async function archivesPresent(run, files, { mountpoint = MOUNTPOINT, dir = TL_ARCHIVE } = {}) {
  const found = new Set();
  const safe = files.filter((file) => /^[A-Za-z0-9][A-Za-z0-9+._-]*$/.test(file));
  const batches = [];
  let batch = [];
  let length = 0;
  for (const file of safe) {
    if (batch.length && length + file.length + 6 > 300) { batches.push(batch); batch = []; length = 0; }
    batch.push(file);
    length += file.length + 6;
  }
  if (batch.length) batches.push(batch);
  for (const group of batches) {
    const { output } = await rc(
      run,
      `cd ${mountpoint}${dir} 2>/dev/null && for f in ${group.join(" ")}; do [ -s "$f" ] && echo "has:$f"; done; :`
    );
    for (const match of String(output).matchAll(/has:([A-Za-z0-9][A-Za-z0-9+._-]*)/g)) {
      if (group.includes(match[1])) found.add(match[1]);
    }
  }
  return found;
}

/** The local TeX Live database tlmgr records its installs in, inside the chroot. */
export const TL_LOCAL_DB = "/usr/share/tlpkg/texlive.tlpdb";

/**
 * Which of the given TeX Live packages the machine's local tlpdb holds.
 *
 * tlmgr writes a `name <package>` block there for every package it installs,
 * so the database is the record of what landed, whatever installed it. Asked
 * by name, like installed() asks apk's, so the answer stays short; batches are
 * sized by length because only the last 400 characters of a command's output
 * come back. A machine without the file (built before the mirror) holds
 * nothing by this measure, and its installs go ahead as they always did.
 *
 * @returns {Promise<string[]>} the names that are installed
 */
export async function installedTl(run, { names, mountpoint = MOUNTPOINT, db = TL_LOCAL_DB } = {}) {
  if (!names || !names.length) return [];
  const asked = new Set(names);
  const found = new Set();
  const batches = [];
  let batch = [];
  let length = 0;
  for (const name of names) {
    if (batch.length && length + name.length + 6 > 300) { batches.push(batch); batch = []; length = 0; }
    batch.push(name);
    length += name.length + 6;
  }
  if (batch.length) batches.push(batch);
  for (const group of batches) {
    const pattern = group.map((name) => name.replace(/[.+]/g, "\\$&")).join("|");
    const result = await inside(
      run, `grep -E "^name (${pattern})$" ${db} 2>/dev/null || true`, { mountpoint }
    );
    for (const line of result.output.split(/\r?\n/)) {
      const match = line.trim().match(/^name ([a-z0-9][a-z0-9+._-]*)$/i);
      if (match && asked.has(match[1])) found.add(match[1]);
    }
  }
  return names.filter((name) => found.has(name));
}

/**
 * Everything needed to go from a formatted disk to a usable Alpine: unpack,
 * mount what a chroot needs, and point apk somewhere that exists.
 *
 * Whether a distribution is there and which is one question (release()),
 * where it was two. `installed` is the answer a caller already has -- the
 * release, or null for none -- so a boot that asked it to decide whether to
 * bootstrap at all does not ask again. `verify: false` leaves out the closing
 * check that apk runs, for a caller that asks it later beside other questions
 * in one chroot (the TeX page does, after its boot); `apk` is then null.
 */
export async function bootstrap(run, {
  name, mountpoint = MOUNTPOINT, transfer = TRANSFER, onStep = () => {}, installed = undefined, verify = true
} = {}) {
  const existing = installed !== undefined ? installed : await release(run, { mountpoint });
  const already = existing !== null;
  let version;
  if (already) {
    version = existing;
    onStep({ type: "already-installed", release: version });
  } else {
    ({ release: version } = await unpack(run, { name, mountpoint, transfer, onStep }));
  }

  await prepare(run, { mountpoint });
  onStep({ type: "prepared" });
  // Once, when the distribution is unpacked: the file is on the disk from then
  // on. Rewriting it on every boot dirtied a chunk per session, and on the
  // prebuilt image it undid the builder's choice of no repository line (its
  // installs name files), bringing back apk's warning about a directory with
  // no index.
  if (!already) await useLocalRepository(run, { mountpoint });
  if (!verify) return { release: version, apk: null, wasAlready: already };

  const check = await inside(run, "apk --version", { mountpoint });
  if (!check.ok) {
    throw new MountError(
      UNKNOWN,
      `Alpine is on the disk but apk will not run inside it. ${check.output}`,
      check.output
    );
  }
  onStep({ type: "ready", apk: check.output.split(/\r?\n/).pop().trim() });

  return { release: version, apk: check.output.split(/\r?\n/).pop().trim(), wasAlready: already };
}
