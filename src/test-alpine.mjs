// Tests for putting a distribution on the disk, against a scripted guest.
//
// The fake guest echoes each command and wraps it at eighty columns, the way a
// real serial console does, so the exit-status protocol is exercised rather than
// assumed.
//
// Run with: node src/test-alpine.mjs

import {
  isInstalled, release, openDisk, unpack, prepare, release_, inside,
  useLocalRepository, addLocal, installFromRepo, installFromTl, installed, bootstrap, stage,
  installPackages, warmEngine, ensureTexmfFontconfig, installedTl, archivesPresent, registerMapFiles,
  RELEASE, TL_CACHE, TL_ARCHIVE, TL_LOCAL_DB
} from "./guest/alpine.js";
import { MountError, MISSING } from "./guest/fs.js";
import { MAX_LINE_BYTES } from "./guest/runner.js";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

function scriptedGuest(replies) {
  const seen = [];
  const run = async (command) => {
    const bare = command.replace(/; echo rc=\$\?$/, "");
    seen.push(bare);
    let reply = "", code = 0;
    for (const [pattern, value] of replies) {
      if (!pattern.test(bare)) continue;
      const resolved = typeof value === "function" ? value(bare, seen) : value;
      if (Array.isArray(resolved)) [reply, code] = resolved;
      else reply = resolved;
      break;
    }
    // A real console echoes the whole line it was sent, suffix included, and
    // wraps it at the terminal width.
    const echoed = command.match(/.{1,80}/g).join("\n");
    const body = [echoed, reply].filter(Boolean).join("\n");
    return command.endsWith("echo rc=$?") ? `${body}\nrc=${code}` : body;
  };
  run.seen = seen;
  return run;
}

/**
 * prepare()'s one command, played against a set of mounts: the mount table
 * read once (`pm=$(mount)`), then each step `{ case "$pm" in *" T "*) echo
 * "$w:T";; *) { [ -d T ] || mkdir -p T; } && MOUNT 2>&1 && echo "$n:T";;
 * esac; }`, chained with &&, so the chain stops at the first mount that
 * fails (`failOn`, a target). And release_()'s, whose steps answer `down:T`
 * for each target that was mounted.
 */
function mountReplies(mounts, { failOn = null } = {}) {
  return [
    [/^w=was; n=new; pm=\$\(mount\); /, (cmd) => {
      const lines = [];
      for (const [, target, mount] of cmd.matchAll(/case "\$pm" in \*" (\S+) "\*\) echo "\$w:\S+";; \*\) \{ \[ -d \S+ \] \|\| mkdir -p \S+; \} && (mount [^;]+?) 2>&1 && echo "\$n:\S+";; esac; \}/g)) {
        if (mounts.has(target)) { lines.push(`was:${target}`); continue; }
        if (target === failOn) return [[...lines, `${mount.split(" ")[0]}: mounting ${target} failed: Permission denied`].join("\n"), 1];
        mounts.add(target);
        lines.push(`new:${target}`);
      }
      return [lines.join("\n"), 0];
    }],
    [/^d=down; pm=\$\(mount\); /, (cmd) => {
      const lines = [];
      for (const [, target] of cmd.matchAll(/case "\$pm" in \*" (\S+) "\*\) umount \S+ 2>&1; echo "\$d:\S+";; esac; \}/g)) {
        if (!mounts.has(target)) continue;
        mounts.delete(target);
        lines.push(`down:${target}`);
      }
      return [lines.join("\n"), 0];
    }]
  ];
}

/** A guest whose disk state changes as commands run. */
function livingGuest({ hasRelease = false, failMount = null } = {}) {
  const state = { hasRelease, mounts: new Set(), repositories: null };
  const run = scriptedGuest([
    ...mountReplies(state.mounts, { failOn: failMount }),
    [/test -f \/disk\/etc\/alpine-release/, () => ["", state.hasRelease ? 0 : 1]],
    [/test -f \/mnt\//, ["", 0]],
    [/^cat \/disk\/etc\/alpine-release/, () =>
      state.hasRelease ? ["3.20.10", 0] : ["", 1]],
    [/gzip -dc .* \| tar -x/, () => { state.hasRelease = true; return ["", 0]; }],
    [/mount \| grep -q ' (\S+) '/, (cmd) => {
      const path = cmd.match(/grep -q ' (\S+) '/)[1];
      return ["", state.mounts.has(path) ? 0 : 1];
    }],
    [/^mount -t|^mount --bind/, (cmd) => {
      // The destination is the last path on the line, whichever form was used.
      const target = cmd.replace(/\s*2>&1\s*$/, "").trim().split(/\s+/).pop();
      state.mounts.add(target);
      return ["", 0];
    }],
    [/^umount (\S+)/, (cmd) => { state.mounts.delete(cmd.split(" ")[1]); return ["", 0]; }],
    [/> \/disk\/etc\/apk\/repositories/, () => { state.repositories = true; return ["", 0]; }],
    [/apk --version/, ["apk-tools 2.14.4", 0]],
    [/apk info/, ["busybox\nmusl\napk-tools", 0]]
  ]);
  run.state = state;
  return run;
}

// -------------------------------------------------------------- detection

console.log("\nseeing what is already on the disk");
{
  const empty = livingGuest();
  check("a formatted but empty disk carries no distribution", !(await isInstalled(empty)));
  eq("and reports no release", await release(empty), null);

  const full = livingGuest({ hasRelease: true });
  check("a disk that has one is recognised", await isInstalled(full));
  eq("and names the release", await release(full), "3.20.10");
}

console.log("\nmounting the disk and naming its release in one command");
{
  // openDisk()'s command, played: the mount succeeds or not, and the release
  // file is there or not. The answers are lines of their own; the echo
  // carries `$m:/disk` and `$r:$v`, never the words.
  const guest = (mounts, release) => scriptedGuest([[/^m=mnt; r=rel; /, (cmd) => {
    if (!mounts) return ["mount: mounting /dev/sda on /disk failed: Invalid argument", 0];
    return [["mnt:/disk", release ? `rel:${release}` : ""].filter(Boolean).join("\n"), 0];
  }]]);
  const both = guest(true, "3.24.0");
  eq("a disk with a distribution is mounted and named", await openDisk(both, { before: "date -s @1 >/dev/null 2>&1" }),
     { mounted: true, release: "3.24.0", output: (await openDisk(guest(true, "3.24.0"))).output });
  eq("in one command", both.seen.length, 1);
  check("which carries the caller's preamble first, then the mount, noatime",
        /^m=mnt; r=rel; date -s @1 >\/dev\/null 2>&1; if .*mount -o noatime \/dev\/sda \/disk 2>&1; then/.test(both.seen[0]),
        both.seen[0]);
  check("and reads the release with the shell's own read", /read -r v < \/disk\/etc\/alpine-release/.test(both.seen[0]) &&
        !/\bcat\b/.test(both.seen[0]), both.seen[0]);
  const blank = await openDisk(guest(true, null));
  eq("a disk with none is mounted and names nothing", [blank.mounted, blank.release], [true, null]);
  const refused = await openDisk(guest(false, null));
  eq("a disk that will not mount says so, for the caller's careful path", [refused.mounted, refused.release], [false, null]);
  const silent = await openDisk(scriptedGuest([[/^m=mnt; /, ["", 0]]]));
  eq("an echo alone is no answer", [silent.mounted, silent.release], [false, null]);
}

// ---------------------------------------------------------------- unpack

console.log("\nunpacking a rootfs onto the disk");
{
  const guest = livingGuest();
  const steps = [];
  const result = await unpack(guest, {
    name: "alpine-minirootfs-3.20.10-x86.tar.gz", onStep: (s) => steps.push(s.type)
  });
  eq("the release comes back", result.release, "3.20.10");
  eq("and the caller is told what happened", steps, ["unpacking", "unpacked"]);
  const extraction = guest.seen.find((c) => c.includes("tar -x"));
  check("extraction reads from the share and writes to the disk",
        /gzip -dc \/mnt\/alpine.*\| tar -x -C \/disk/.test(extraction), extraction);
  // busybox here was built without tar's compression applets, so -z is not an
  // option it has. Piping through gzip works whether or not it was.
  check("decompression does not rely on tar having -z",
        !/tar -[a-z]*z/.test(extraction), extraction);
  check("stderr is redirected for the group, not into the archive stream",
        /\} 2>&1$/.test(extraction), extraction);
}
{
  // The 9p share is browser memory and is empty again after a reload.
  const guest = scriptedGuest([
    [/test -f \/disk\/etc\/alpine-release/, ["", 1]],
    [/test -f \/mnt\//, ["", 1]]
  ]);
  let err = null;
  try { await unpack(guest, { name: "gone.tar.gz" }); } catch (e) { err = e; }
  eq("a rootfs that is not in the share is reported as missing", err.reason, MISSING);
  check("and nothing is extracted", !guest.seen.some((c) => c.includes("tar -x")));
}
{
  // Overlaying one distribution on another leaves a mixture neither package
  // manager can reason about, so this has to be refused rather than merged.
  const guest = livingGuest({ hasRelease: true });
  let err = null;
  try { await unpack(guest, { name: "alpine.tar.gz" }); } catch (e) { err = e; }
  check("unpacking over an existing distribution is refused", err instanceof MountError);
  check("and the message names what is already there",
        /3\.20\.10/.test(err.message), err.message);
  check("nothing was extracted", !guest.seen.some((c) => c.includes("tar -x")));
}
{
  // The disk's state is the fact that decides; the share is staging the caller
  // arranges. With both wrong, the disk's refusal is the one that helps -- the
  // other would send the caller to fetch an archive that cannot be unpacked.
  const guest = livingGuest({ hasRelease: true });
  let err = null;
  try { await unpack(guest, { name: "never-staged.tar.gz" }); } catch (e) { err = e; }
  check("a disk with a distribution is refused before the share is even checked",
        /already carries/.test(err.message), err.message);
  check("and the share was never consulted",
        !guest.seen.some((c) => /test -f \/mnt\//.test(c)),
        JSON.stringify(guest.seen.filter((c) => c.includes("/mnt/"))));
}
{
  // An archive that extracts but is not a rootfs.
  const guest = scriptedGuest([
    [/test -f \/mnt\//, ["", 0]],
    [/test -f \/disk\/etc\/alpine-release/, ["", 1]],
    [/^cat \/disk\/etc\/alpine-release/, ["", 1]],
    [/gzip -dc .* \| tar -x/, ["", 0]]
  ]);
  let err = null;
  try { await unpack(guest, { name: "not-a-rootfs.tar.gz" }); } catch (e) { err = e; }
  check("an archive that is not a rootfs is caught", err instanceof MountError);
  check("and says so", new RegExp(RELEASE).test(err.message), err.message);
}
{
  // A short read from the share aborts tar mid-extract. The retry reads from
  // the beginning and completes; a user sees a slow unpack, not a failure.
  const state = { attempts: 0, hasRelease: false };
  const guest = scriptedGuest([
    [/test -f \/mnt\//, ["", 0]],
    [/test -f \/disk\/etc\/alpine-release/, () => ["", state.hasRelease ? 0 : 1]],
    [/^cat \/disk\/etc\/alpine-release/, () => (state.hasRelease ? ["3.20.10", 0] : ["", 1])],
    [/gzip -dc .* \| tar -x/, () => {
      state.attempts += 1;
      if (state.attempts === 1) return ["tar: short read", 2];
      state.hasRelease = true;
      return ["", 0];
    }]
  ]);
  const steps = [];
  const result = await unpack(guest, {
    name: "alpine-minirootfs-3.20.10-x86.tar.gz", onStep: (s) => steps.push(s.type)
  });
  eq("a failed extraction is retried once", state.attempts, 2);
  eq("and the caller sees the retry", steps, ["unpacking", "retrying", "unpacked"]);
  eq("the retry still reports the release", result.release, "3.20.10");
  check("no cleanup ran between the attempts",
        !guest.seen.some((c) => /^rm -rf/.test(c)));
}
{
  // Failing twice is worth reporting: by then it is the archive or the share,
  // not a race. A truncated extraction can leave the release file behind, and
  // the guard above would refuse the next attempt because of it -- so the
  // partial tree is cleared, and the error carries what the guest actually
  // printed, which is the only place the reason is.
  const state = { attempts: 0 };
  const guest = scriptedGuest([
    [/test -f \/mnt\//, ["", 0]],
    [/test -f \/disk\/etc\/alpine-release/, ["", 1]],
    [/^cat \/disk\/etc\/alpine-release/, ["", 1]],
    [/gzip -dc .* \| tar -x/, () => {
      state.attempts += 1;
      return [`tar: short read (${state.attempts})`, 2];
    }]
  ]);
  let err = null;
  try { await unpack(guest, { name: "alpine.tar.gz" }); } catch (e) { err = e; }
  eq("an extraction that fails twice is not retried again", state.attempts, 2);
  check("an extraction that fails twice gives up", err instanceof MountError);
  check("the message quotes the second attempt",
        /failed twice/.test(err.message) && /short read \(2\)/.test(err.message), err.message);
  check("both attempts are kept in the output",
        /first attempt[\s\S]*short read \(1\)[\s\S]*second attempt[\s\S]*short read \(2\)/.test(
          err.output || ""), err.output);
  eq("the partial tree was cleared afterwards",
     guest.seen.filter((c) => /^rm -rf \/disk\/\* \/disk\/\.\[!\.\]\*/.test(c)).length, 1);
}

// --------------------------------------------------------------- chroot

console.log("\npreparing a chroot");
{
  const guest = livingGuest({ hasRelease: true });
  const { mounted } = await prepare(guest);
  eq("proc, sys and dev are all mounted",
     mounted.map((m) => m.target), ["/disk/proc", "/disk/sys", "/disk/dev"]);
  check("newly", mounted.every((m) => !m.alreadyMounted), JSON.stringify(mounted));
  check("dev is bound from the outer guest rather than created",
        guest.seen.some((c) => /mount --bind \/dev \/disk\/dev/.test(c)),
        JSON.stringify(guest.seen.filter((c) => c.includes("dev"))));
  // Three round trips a mount -- is it there, mkdir, mount -- were nine on
  // every boot and on every compile after a sync.
  eq("all three in one command", guest.seen.length, 1);

  // These stack like any other mount, so a second boot must not pile them up.
  const again = await prepare(guest);
  check("preparing twice mounts nothing again",
        again.mounted.every((m) => m.alreadyMounted), JSON.stringify(again.mounted));
  eq("and asks once again", guest.seen.length, 2);

  const { released } = await release_(guest);
  eq("and they come down innermost first",
     released, ["/disk/dev", "/disk/sys", "/disk/proc"]);
  eq("in one command too", guest.seen.length, 3);
  check("and are down", guest.state.mounts.size === 0);
  eq("taking down what is not mounted takes down nothing", (await release_(guest)).released, []);

  // The Shell's release after a sync rides the remount's own line, so no
  // other caller's command lands between the two.
  const seen = guest.seen.length;
  await prepare(guest, { after: 'pkill -CONT -s "$s"' });
  eq("a command to run after the mounts goes in the same line", guest.seen.length, seen + 1);
  check("after every mount step, whatever they answered",
        /&& echo "\$n:\/disk\/dev";; esac; \}; pkill -CONT -s "\$s"$/.test(guest.seen[guest.seen.length - 1]),
        guest.seen[guest.seen.length - 1]);
}
{
  // The chain stops at the first mount that fails, and that one is named.
  const guest = livingGuest({ hasRelease: true, failMount: "/disk/sys" });
  let err = null;
  try { await prepare(guest); } catch (e) { err = e; }
  check("a mount that fails is a MountError", err instanceof MountError, err && err.message);
  check("naming the mount that failed", err && /preparing \/disk\/sys failed/.test(err.message), err && err.message);
  check("with the guest's words", err && /Permission denied/.test(err.output || ""), err && err.output);
  check("and the mounts after it were not attempted", !guest.state.mounts.has("/disk/dev"));
}
{
  // The echoed command names every target too; only an answer on a line of
  // its own counts. A guest that answers nothing has mounted nothing.
  const guest = scriptedGuest([[/^w=was; n=new; /, ["", 1]]]);
  let err = null;
  try { await prepare(guest); } catch (e) { err = e; }
  check("an echo alone is no answer", err instanceof MountError && /\/disk\/proc/.test(err.message), err && err.message);
}
{
  // The same two commands through a real shell, with mount, umount and mkdir
  // as functions over a file of mounts: the grouping, the && chain and the
  // answers are the shell's, not this suite's reading of them. On stdin, not
  // -c: an MSYS shell spawned from Windows halves a command line's backslashes.
  const shell = [process.env.RRD_SH, "sh", "bash", "dash"].filter(Boolean).find((sh) => {
    const probe = spawnSync(sh, ["-c", "command -v grep >/dev/null && echo ok"], { encoding: "utf8" });
    return !probe.error && /ok\s*$/.test(String(probe.stdout));
  });
  if (!shell) {
    console.log("  SKIP  no POSIX shell here to run the mount commands on");
  } else {
    const dir = mkdtempSync(join(tmpdir(), "rrd-mounts-"));
    // Relative to a working directory: WSL's bash.exe, the bash on a
    // PowerShell PATH, cannot open a C:/ path.
    const stubs = [
      `m=./mounts; [ -f "$m" ] || : > "$m"`,
      `mount() { if [ $# -eq 0 ]; then cat "$m"; else eval "t=\\\${$#}"; [ "$t" = "$FAIL" ] && { echo "mount: $t: Permission denied"; return 1; }; echo "x on $t type x" >> "$m"; fi; }`,
      `umount() { grep -v " $1 " "$m" > "$m.n"; mv "$m.n" "$m"; }`,
      "mkdir() { :; }"
    ].join("\n") + "\n";
    const real = (fail = "") => async (command) =>
      spawnSync(shell, [], { cwd: dir, encoding: "utf8", input: `FAIL='${fail}'\n${stubs}${command}\n` }).stdout;
    try {
      const first = await prepare(real());
      eq("a real shell mounts all three", first.mounted.map((m) => [m.target, m.alreadyMounted]),
         [["/disk/proc", false], ["/disk/sys", false], ["/disk/dev", false]]);
      const second = await prepare(real());
      check("and finds them there the second time", second.mounted.every((m) => m.alreadyMounted), JSON.stringify(second.mounted));
      eq("takes them down innermost first", (await release_(real())).released, ["/disk/dev", "/disk/sys", "/disk/proc"]);
      eq("and finds nothing to take down after", (await release_(real())).released, []);
      let err = null;
      try { await prepare(real("/disk/sys")); } catch (e) { err = e; }
      check("a mount the shell refuses is named", err && /preparing \/disk\/sys failed/.test(err.message), err && err.message);
      eq("the chain stopped there", (await release_(real())).released, ["/disk/proc"]);
      await prepare(real(), { after: "echo ran >> ./after" });
      try { await prepare(real("/disk/sys"), { after: "echo ran >> ./after" }); } catch { /* named above */ }
      eq("a command after the mounts runs once they are up, and also when one failed",
         spawnSync(shell, [], { cwd: dir, encoding: "utf8", input: "cat ./after\n" }).stdout.trim(), "ran\nran");
      // openDisk() through the same shell, against a mountpoint in the scratch
      // directory that holds a release file -- and one that does not.
      spawnSync(shell, [], { cwd: dir, encoding: "utf8", input: "mkdir -p d/etc e && printf '3.24.0\\n' > d/etc/alpine-release\n" });
      const opened = await openDisk(real(), { mountpoint: "./d", before: "x=1" });
      eq("a real shell mounts the disk and reads its release", [opened.mounted, opened.release], [true, "3.24.0"]);
      const none = await openDisk(real(), { mountpoint: "./e" });
      eq("and names none on a disk without one", [none.mounted, none.release], [true, null]);
      const refusedDisk = await openDisk(real("./f"), { mountpoint: "./f" });
      eq("and one the shell will not mount is not mounted", [refusedDisk.mounted, refusedDisk.release], [false, null]);
    } finally {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* left in tmp */ }
    }
  }
}
{
  const guest = livingGuest({ hasRelease: true });
  const result = await inside(guest, "apk info");
  // The exact wire matters: stdin from /dev/null is what keeps a command that
  // reads it (a bare `latex`) from seizing the console the commands arrive on.
  check("a command runs through chroot with stdin from /dev/null",
        guest.seen.some((c) => /^chroot \/disk \/bin\/sh -c 'apk info' <\/dev\/null 2>&1$/.test(c)),
        JSON.stringify(guest.seen));
  check("and its output comes back", result.output.includes("musl"), result.output);
}
{
  // Two levels of shell, so a quote in the command must not end the outer one.
  const guest = livingGuest({ hasRelease: true });
  await inside(guest, `echo 'hello world' > /tmp/x`);
  const sent = guest.seen.find((c) => c.startsWith("chroot"));
  check("single quotes are re-quoted rather than breaking the command",
        sent.includes(`'\\''hello world'\\''`), sent);
}

// ---------------------------------------------------------- engine warm-up

console.log("\nwarming the engine up");
{
  const guest = scriptedGuest([[/pdflatex/, ["", 0]]]);
  const result = await warmEngine(guest);
  check("it ran", result.ran && result.code === 0, JSON.stringify(result));
  const mount = guest.seen.findIndex((c) => /mount -t tmpfs .* \/disk\/run/.test(c));
  const pass = guest.seen.findIndex((c) => c.startsWith("chroot") && c.includes("pdflatex"));
  const umount = guest.seen.findIndex((c) => /^umount \/disk\/run/.test(c));
  check("in a tmpfs over the chroot's /run, mounted first and taken down after",
        mount >= 0 && pass > mount && umount > pass, JSON.stringify(guest.seen));
  check("the document is written and compiled inside that tmpfs, never on the disk",
        /cd \/run && printf .*> warm\.tex && pdflatex/.test(guest.seen[pass]), guest.seen[pass]);
  check("the engine's chatter does not cross the console", /warm\.tex > \/dev\/null/.test(guest.seen[pass]));
}
{
  const guest = scriptedGuest([[/mount -t tmpfs/, ["", 1]]]);
  const result = await warmEngine(guest);
  check("a machine without /run is not warmed", result.ran === false);
  check("and nothing runs or unmounts", !guest.seen.some((c) => c.startsWith("chroot") || c.startsWith("umount")));
}
{
  // Stopped part way: the run's runner refuses, the cleanup runner still
  // takes the tmpfs down -- a Stop must not leave it mounted.
  const guest = scriptedGuest([]);
  const stopped = async (command, options) => {
    if (command.startsWith("chroot")) { const e = new Error("stopped"); e.cancelled = true; throw e; }
    return guest(command, options);
  };
  let error = null;
  try { await warmEngine(stopped, { cleanup: guest }); } catch (err) { error = err; }
  check("a stopped warm-up reports the stop", error && error.cancelled);
  check("and still unmounts through the cleanup runner", guest.seen.some((c) => /^umount \/disk\/run/.test(c)));
}
{
  const guest = scriptedGuest([[/xelatex/, ["", 0]]]);
  await warmEngine(guest, { command: "xelatex -interaction=nonstopmode -synctex=1" });
  check("the engine is the caller's", guest.seen.some((c) => c.includes("&& xelatex -interaction")));
}

console.log("\nregistering the TeX fonts with fontconfig");
{
  const guest = scriptedGuest([]);
  await ensureTexmfFontconfig(guest);
  const sent = guest.seen.find((c) => c.startsWith("chroot"));
  // The image bakes the file; rewriting the same bytes every session dirtied
  // a block for the next sync to upload.
  check("the file is written only when it does not already name the tree",
        /grep -qF .*fonts\/opentype.*\/09-texlive\.conf 2>\/dev\/null \|\| \{ mkdir -p/.test(sent), sent);
  check("and names both font directories", /fonts\/opentype/.test(sent) && /fonts\/truetype/.test(sent));
}

// ----------------------------------------------------------------- apk

console.log("\napk, offline");
{
  const guest = livingGuest({ hasRelease: true });
  const result = await useLocalRepository(guest);
  eq("apk is pointed at a local directory", result.repositories, "/var/cache/packages");
  check("the remote repository list is replaced, not appended to",
        guest.seen.some((c) => /> \/disk\/etc\/apk\/repositories/.test(c) && !c.includes(">>")),
        JSON.stringify(guest.seen.filter((c) => c.includes("repositories"))));
}
{
  // The installed list is read from apk's database by name, not from apk
  // info: the console keeps only the last 400 characters of a command's
  // output, and the full package list is far longer than that. Names that are
  // not asked about -- or that are not P: records -- do not leak in.
  const guest = scriptedGuest([
    [/lib\/apk\/db\/installed/, ["P:busybox\nsome prose about the database\nP:apk-tools\nP:musl", 0]]
  ]);
  const list = await installed(guest, { names: ["busybox", "musl", "bash"] });
  eq("the database answers for exactly the names asked", list, ["busybox", "musl"]);
}
{
  const guest = scriptedGuest([
    [/apk add/, ["ERROR: unable to select packages: so:libfoo.so.1 (no such package)", 1]]
  ]);
  let err = null;
  try { await addLocal(guest, { file: "/var/cache/packages/vim.apk" }); } catch (e) { err = e; }
  check("a package with unmet dependencies fails loudly", err instanceof MountError);
  check("and apk's own words are kept",
        /no such package/.test(err.output), err.output);
}
{
  const guest = scriptedGuest([[/apk add/, ["OK: 12 MiB in 20 packages", 0]]]);
  const result = await addLocal(guest, { file: "/var/cache/packages/vim.apk" });
  check("a local package installs offline", result.output.includes("20 packages"));
  const sent = guest.seen.find((c) => c.includes("apk add"));
  // Offline means nothing is checked against a remote index. That is a real
  // reduction in assurance, so it should be visible in the command.
  check("with untrusted and no-network both explicit",
        sent.includes("--allow-untrusted") && sent.includes("--no-network"), sent);
}

// ---------------------------------------------------------- packages

console.log("\ninstalling packages the same way the rootfs arrived");
{
  const guest = scriptedGuest([
    [/test -f \/mnt\//, ["", 0]],
    [/^cp \/mnt\//, ["", 0]],
    [/lib\/apk\/db\/installed/, (cmd, seen) => {
      const done = seen.some((c) => c.includes("apk add"));
      return [done ? "P:busybox\nP:musl\nP:ncurses-libs\nP:vim" : "P:busybox\nP:musl", 0];
    }],
    [/apk add/, ["OK: 30 MiB in 18 packages", 0]]
  ]);
  const steps = [];
  const result = await installPackages(guest, {
    names: ["vim-9.1.apk", "ncurses-libs-6.4.apk"], onStep: (s) => steps.push(s.type)
  });

  eq("each package is staged, then all are installed together",
     steps, ["staged", "staged", "installing", "installed"]);
  eq("and the caller learns what actually appeared", result.added, ["ncurses-libs", "vim"]);

  const add = guest.seen.find((c) => c.includes("apk add"));
  // One invocation, not one per file. A package with dependencies fails alone
  // and succeeds when its dependencies are named alongside it, because apk
  // resolves the set it is handed.
  eq("only one apk invocation", guest.seen.filter((c) => c.includes("apk add")).length, 1);
  // The file names never go on the console. A selection large enough to spell
  // out is kilobytes of command line, and the guest's console drops the end of
  // a line past ~900 bytes -- the shell then waits forever on a command it
  // never fully received. A glob in a per-install batch directory keeps the
  // line short and still hands apk exactly this set.
  const batch = (add.match(/\/var\/cache\/packages\/(\S+?)\/\*\.apk/) || [])[1];
  check("apk is handed a glob in a batch directory, not a spelled-out list",
        batch != null && !add.includes("vim-9.1.apk"), add);
  const copies = guest.seen.filter((c) => /^cp \/mnt\//.test(c));
  check("both packages were staged into that same batch directory",
        copies.length === 2 && copies.every((c) => c.includes(`/${batch}/`)),
        JSON.stringify(copies));
  check("and the staged copies are removed once the install succeeds",
        guest.seen.some((c) => c === `rm -rf /disk/var/cache/packages/${batch}`),
        JSON.stringify(guest.seen.filter((c) => c.includes("rm "))));
  check("read from the disk, not the transfer share",
        add.includes("/var/cache/packages/") && !add.includes("/mnt/"), add);
}
{
  // Staging is the same two-step the rootfs took: share to disk, then use it.
  const guest = scriptedGuest([[/test -f \/mnt\//, ["", 0]], [/^cp /, ["", 0]]]);
  const result = await stage(guest, { name: "vim-9.1.apk" });
  eq("a package lands in the cache on the disk", result.onDisk, "/disk/var/cache/packages/vim-9.1.apk");
  eq("and is named to apk by its path inside the chroot", result.path, "/var/cache/packages/vim-9.1.apk");
}
{
  const guest = scriptedGuest([[/test -f \/mnt\//, ["", 1]]]);
  let err = null;
  try { await stage(guest, { name: "gone.apk" }); } catch (e) { err = e; }
  eq("a package missing from the share is reported as missing", err.reason, MISSING);
  check("and nothing is copied", !guest.seen.some((c) => c.startsWith("cp ")));
}
{
  // The common offline failure: apk can only use what it is handed.
  const guest = scriptedGuest([
    [/test -f \/mnt\//, ["", 0]],
    [/^cp \/mnt\//, ["", 0]],
    [/apk info/, ["busybox\nmusl", 0]],
    [/apk add/, ["ERROR: unable to select packages:\n  so:libncursesw.so.6 (no such package)\n  required by: vim-9.1", 1]]
  ]);
  let err = null;
  try { await installPackages(guest, { names: ["vim-9.1.apk"] }); } catch (e) { err = e; }
  check("an unmet dependency fails", err instanceof MountError);
  check("and the message says what to do about it",
        /add that package to the same selection/.test(err.message), err.message);
  check("naming the dependency apk asked for",
        /libncursesw/.test(err.message), err.message);
  check("the staged files are kept for a retry, not deleted after the failure",
        !guest.seen.some((c) => c.startsWith("rm -rf")),
        JSON.stringify(guest.seen.filter((c) => c.includes("rm "))));
}
{
  let err = null;
  try { await installPackages(scriptedGuest([]), { names: [] }); } catch (e) { err = e; }
  check("an empty selection is refused rather than running apk with no arguments",
        err instanceof Error, String(err));
}

// ------------------------------------------------------ installing by name

console.log("\ninstalling from the local repository by name");
{
  // The image builder bakes the rest of the distribution into the repository
  // directory, and repo.json says which file carries which name -- there is no
  // APKINDEX, so the file path is what apk is handed. What was not installed
  // before is what gets reported.
  const repo = new Map([
    ["texmf-dist-langgerman", { file: "texmf-dist-langgerman-2024.0-r5.apk", deps: [] }]
  ]);
  const guest = scriptedGuest([
    [/apk add/, ["OK: 700 MiB in 400 packages", 0]],
    [/lib\/apk\/db\/installed/, (cmd, seen) => {
      const done = seen.some((c) => c.includes("apk add"));
      return [done ? "P:busybox\nP:musl\nP:apk-tools\nP:texmf-dist-langgerman" : "P:busybox\nP:musl\nP:apk-tools", 0];
    }]
  ]);
  const result = await installFromRepo(guest, { names: ["texmf-dist-langgerman"], repo });

  eq("what appeared is what is reported", result.added, ["texmf-dist-langgerman"]);
  const add = guest.seen.find((c) => c.includes("apk add"));
  check("the package's file goes on the command line, where it belongs",
        /apk add --allow-untrusted --no-network --no-scripts \/var\/cache\/packages\/texmf-dist-langgerman-2024\.0-r5\.apk/.test(add), add);
  check("offline and untrusted, like every other local install",
        add.includes("--allow-untrusted") && add.includes("--no-network"), add);
  check("apk's triggers are suppressed; the map database is not their business here",
        add.includes("--no-scripts"), add);
  check("mktexlsr runs by hand instead, so the new files are found",
        guest.seen.some((c) => c.includes("mktexlsr")), JSON.stringify(guest.seen));
  check("a language package owes no map rebuild",
        !guest.seen.some((c) => c.includes("updmap-sys")), JSON.stringify(guest.seen));
}
{
  // With the fragment paths in repo.json, the map database is amended in
  // place rather than regenerated: appending one small fragment to pdftex.map
  // is what the next pdflatex needs, and updmap-sys would spend an hour on
  // this emulator reproducing, byte for byte, the maps that are already there.
  const repo = new Map([
    ["texmf-dist-fontawesome5", {
      file: "texmf-dist-fontawesome5-2024.0-r0.apk", deps: [], maps: true,
      mapFiles: ["usr/share/texmf-dist/fonts/map/dvips/fontawesome5/fontawesome5.map"]
    }]
  ]);
  const guest = scriptedGuest([
    [/apk add/, ["", 0]],
    [/lib\/apk\/db\/installed/, ["", 0]],
    [/kpsewhich pdftex.map/, ["/usr/share/texmf-var/fonts/map/pdftex/updmap/pdftex.map", 0]]
  ]);
  await installFromRepo(guest, { names: ["texmf-dist-fontawesome5"], repo });

  const register = guest.seen.find((c) => c.includes("kpsewhich pdftex.map"));
  check("a known fragment is registered without rebuilding the map database",
        Boolean(register), JSON.stringify(guest.seen));
  check("the live map file and the config are the ones kpsewhich resolves",
        Boolean(register) && register.includes("pd=$(kpsewhich pdftex.map)") &&
        register.includes("cfg=$(kpsewhich updmap.cfg)"), register);
  check("the fragment is verified at the guest path repo.json recorded",
        Boolean(register) &&
        register.includes('for p in usr/share/texmf-dist/fonts/map/dvips/fontawesome5/fontawesome5.map; do f="/$p"') &&
        register.includes('test -r "$f"'),
        register);
  check("its Map line is recorded in updmap.cfg when it is not already there",
        Boolean(register) && register.includes('b="${p##*/}"') &&
        register.includes('grep -qxF "Map $b" "$cfg" || echo "Map $b" >> "$cfg"'),
        register);
  check("and the fragment is appended to the map file once, behind a marker",
        Boolean(register) &&
        register.includes('grep -qF "% tex-repo: $p" "$pd" || { echo "% tex-repo: $p"; cat "$f"; } >> "$pd"'),
        register);
  check("updmap-sys does not run for it",
        !guest.seen.some((c) => c.includes("updmap-sys")), JSON.stringify(guest.seen));
}
{
  // The fast path is best-effort: the script prints needs-updmap and exits 9
  // the moment a lookup fails, and the install falls back to the full rebuild
  // rather than leaving a fragment unregistered. The exit code is the signal,
  // not the text -- the console echoes the command, marker text and all.
  const repo = new Map([
    ["texmf-dist-fontawesome5", {
      file: "texmf-dist-fontawesome5-2024.0-r0.apk", deps: [], maps: true,
      mapFiles: ["usr/share/texmf-dist/fonts/map/dvips/fontawesome5/fontawesome5.map"]
    }]
  ]);
  const guest = scriptedGuest([
    [/apk add/, ["", 0]],
    [/lib\/apk\/db\/installed/, ["", 0]],
    [/kpsewhich pdftex.map/, ["needs-updmap", 9]]
  ]);
  await installFromRepo(guest, { names: ["texmf-dist-fontawesome5"], repo });
  check("a failed lookup falls back to the full map rebuild",
        guest.seen.some((c) => c.includes("updmap-sys --syncwithtrees && updmap-sys")),
        JSON.stringify(guest.seen));
}
{
  // A map-carrying package whose fragments repo.json does not name (an older
  // index, or one like fontsextra whose paths were never recorded) is the
  // case the rebuild exists for.
  const repo = new Map([
    ["texmf-dist-fontutils", { file: "texmf-dist-fontutils-2024.0-r5.apk", deps: [], maps: true }]
  ]);
  const guest = scriptedGuest([
    [/apk add/, ["", 0]],
    [/lib\/apk\/db\/installed/, ["", 0]]
  ]);
  await installFromRepo(guest, { names: ["texmf-dist-fontutils"], repo });
  check("a map-carrying package with unnamed fragments rebuilds the map database",
        guest.seen.some((c) => c.includes("updmap-sys --syncwithtrees && updmap-sys")),
        JSON.stringify(guest.seen));
}
{
  // A package that depends on another repository member drags it into the same
  // invocation -- apk resolves what it is handed together -- so the installed
  // database only has to explain the rest.
  const repo = new Map([
    ["texmf-dist-langjapanese", { file: "texmf-dist-langjapanese-2024.0-r5.apk", deps: ["texmf-dist-langcjk"] }],
    ["texmf-dist-langcjk", { file: "texmf-dist-langcjk-2024.0-r5.apk", deps: ["texmf-dist-langkorean"] }],
    ["texmf-dist-langkorean", { file: "texmf-dist-langkorean-2024.0-r5.apk", deps: [] }]
  ]);
  const guest = scriptedGuest([
    [/apk add/, ["", 0]],
    [/lib\/apk\/db\/installed/, ["", 0]]
  ]);
  await installFromRepo(guest, { names: ["texmf-dist-langjapanese"], repo });

  const adds = guest.seen.filter((c) => c.includes("apk add"));
  eq("the dependency closure is one invocation", adds.length, 1);
  const files = adds[0].match(/texmf-dist-lang\w+-\d[\w.-]*\.apk/g) || [];
  eq("the requested package first, then what it needs, transitively",
     files, [
       "texmf-dist-langjapanese-2024.0-r5.apk",
       "texmf-dist-langcjk-2024.0-r5.apk",
       "texmf-dist-langkorean-2024.0-r5.apk"
     ]);
}
{
  // A name asked for twice, or needed and asked for, is installed once.
  const repo = new Map([
    ["texmf-dist-pstricks", { file: "texmf-dist-pstricks-2024.0-r5.apk", deps: ["texmf-dist-plaingeneric"] }],
    ["texmf-dist-plaingeneric", { file: "texmf-dist-plaingeneric-2024.0-r5.apk", deps: [] }]
  ]);
  const guest = scriptedGuest([
    [/apk add/, ["", 0]],
    [/lib\/apk\/db\/installed/, ["", 0]]
  ]);
  await installFromRepo(guest, { names: ["texmf-dist-pstricks", "texmf-dist-plaingeneric"], repo });

  const add = guest.seen.find((c) => c.includes("apk add"));
  const files = add.match(/texmf-dist-\w+-\d[\w.-]*\.apk/g) || [];
  eq("no duplicates, requested order kept", files, [
    "texmf-dist-pstricks-2024.0-r5.apk",
    "texmf-dist-plaingeneric-2024.0-r5.apk"
  ]);
}
{
  // A selection longer than one batch becomes one invocation per batch, the
  // same limit installPackages uses: a console line long enough to threaten
  // the tail window is chunked rather than risked.
  const names = Array.from({ length: 12 }, (_, i) => `texmf-dist-p${i}`);
  const repo = new Map(names.map((name) => [name, { file: `${name}-2024.0-r5.apk`, deps: [] }]));
  const guest = scriptedGuest([
    [/apk add/, ["", 0]],
    [/lib\/apk\/db\/installed/, ["", 0]]
  ]);
  await installFromRepo(guest, { names, repo });

  const adds = guest.seen.filter((c) => c.includes("apk add"));
  eq("twelve names run as two invocations", adds.length, 2);
  eq("ten then two",
     adds.map((c) => (c.match(/texmf-dist-p\d+/g) || []).length), [10, 2]);
  check("every name is named exactly once",
        names.every((n) => adds.filter(
          (c) => c.replace(/'/g, " ").split(/\s+/).some((w) => w.includes(`${n}-`))).length === 1));
}
{
  // An unknown name, a malformed one, an empty request and a missing index all
  // fail before anything runs -- there is no name-only fallback apk could use.
  const repo = new Map([["texmf-dist-langgerman", { file: "texmf-dist-langgerman-2024.0-r5.apk", deps: [] }]]);
  const refusals = [
    ["an unknown name", { names: ["texmf-dist-x"], repo }],
    ["a malformed name", { names: ["not a name!"], repo }],
    ["an empty request", { names: [], repo }],
    ["no repository index", { names: ["texmf-dist-langgerman"] }]
  ];
  const guest = scriptedGuest([[/apk info/, ["busybox", 0]]]);
  for (const [label, options] of refusals) {
    let err = null;
    try { await installFromRepo(guest, options); } catch (e) { err = e; }
    check(`refused before anything ran: ${label}`, err instanceof Error, String(err));
  }
  let err = null;
  const broken = new Map([["a", { file: "a.apk", deps: ["b"] }]]);
  try { await installFromRepo(guest, { names: ["a"], repo: broken }); } catch (e) { err = e; }
  check("a dependency the index does not carry is refused too",
        err instanceof Error && /b is not in this machine's repository/.test(err.message), String(err));
  eq("and nothing was sent", guest.seen, []);
}
{
  const repo = new Map([["texmf-dist-x", { file: "texmf-dist-x-2024.0-r5.apk", deps: [] }]]);
  const guest = scriptedGuest([
    [/lib\/apk\/db\/installed/, ["", 0]],
    [/apk add/, ["ERROR: unable to select packages: texmf-dist (no such package)", 1]]
  ]);
  let err = null;
  try { await installFromRepo(guest, { names: ["texmf-dist-x"], repo }); } catch (e) { err = e; }
  check("an apk failure is a MountError", err instanceof MountError);
  check("with apk's own words kept", err && /no such package/.test(err.output), err && err.message);
}

// ----------------------------------------------------------- bootstrap

console.log("\nfrom a formatted disk to a working apk");
{
  const guest = livingGuest();
  const steps = [];
  const result = await bootstrap(guest, {
    name: "alpine-minirootfs-3.20.10-x86.tar.gz", onStep: (s) => steps.push(s.type)
  });
  eq("it unpacks, prepares and checks apk",
     steps, ["unpacking", "unpacked", "prepared", "ready"]);
  eq("reporting the release", result.release, "3.20.10");
  eq("and the apk that runs inside it", result.apk, "apk-tools 2.14.4");
  check("this was a fresh install", result.wasAlready === false);
}
{
  // The second boot of a machine that already has one: nothing to unpack, but
  // the chroot mounts are gone with the previous kernel and must be remade.
  const guest = livingGuest({ hasRelease: true });
  const steps = [];
  const result = await bootstrap(guest, { name: "alpine.tar.gz", onStep: (s) => steps.push(s.type) });
  eq("an existing distribution is not unpacked again",
     steps, ["already-installed", "prepared", "ready"]);
  check("and is reported as already there", result.wasAlready === true);
  check("nothing was extracted", !guest.seen.some((c) => c.includes("tar -x")));
  // Whether one is there and which was a test -f and then a cat.
  eq("whether it is there and which is one question", guest.seen.filter((c) => /alpine-release/.test(c)).length, 1);
}
{
  // A boot that already asked which release is there hands the answer over,
  // and leaves the apk check for later, beside its own questions.
  const guest = livingGuest({ hasRelease: true });
  const steps = [];
  const result = await bootstrap(guest, { name: "alpine.tar.gz", installed: "3.20.10", verify: false, onStep: (s) => steps.push(s.type) });
  eq("the release it is handed is not asked again", guest.seen.filter((c) => /alpine-release/.test(c)).length, 0);
  eq("the mounts are made, and that is all", steps, ["already-installed", "prepared"]);
  eq("one command in all", guest.seen.length, 1);
  eq("and the release is the one handed over, with no apk checked", [result.release, result.apk, result.wasAlready], ["3.20.10", null, true]);
}
{
  // Handed "none", it unpacks as ever.
  const guest = livingGuest();
  const steps = [];
  await bootstrap(guest, { name: "alpine.tar.gz", installed: null, onStep: (s) => steps.push(s.type) });
  eq("a disk said to have none is unpacked and checked", steps, ["unpacking", "unpacked", "prepared", "ready"]);
}
{
  // Unpacked, but the binaries will not run: wrong architecture, or a musl
  // loader that is not where the binaries expect it.
  const guest = scriptedGuest([
    [/test -f \/mnt\//, ["", 0]],
    [/test -f \/disk\/etc\/alpine-release/, ["", 0]],
    [/^cat \/disk\/etc\/alpine-release/, ["3.20.10", 0]],
    ...mountReplies(new Set()),
    [/> \/disk\/etc\/apk\/repositories/, ["", 0]],
    [/apk --version/, ["chroot: can't execute '/bin/sh': Exec format error", 1]]
  ]);
  let err = null;
  try { await bootstrap(guest, { name: "wrong-arch.tar.gz" }); } catch (e) { err = e; }
  check("a rootfs that cannot execute is caught rather than declared ready",
        err instanceof MountError);
  check("and the guest's own complaint is surfaced",
        /Exec format error/.test(err.message), err.message);
}

// ------------------------------------------------------------ tlmgr
console.log("\na TeX Live package already installed is not installed again");
{
  // The owner map keeps naming a package after it lands, so every compile of
  // a document importing it asked again: 63 s of tlmgr and mktexlsr on the
  // TeX image to hear "package already present", after a first install of 96 s.
  const repo = new Map([
    ["fontawesome5", { file: "fontawesome5.tar.xz", deps: [], tl: true, maps: true,
      mapFiles: ["usr/share/texmf-dist/fonts/map/dvips/fontawesome5/fontawesome5.map"] }]
  ]);
  const guest = scriptedGuest([
    [/grep -E "\^name \(fontawesome5\)\$" \/usr\/share\/tlpkg\/texlive\.tlpdb/, ["name fontawesome5", 0]]
  ]);
  const result = await installFromTl(guest, { names: ["fontawesome5"], repo });
  eq("nothing is reported installed", result.added, []);
  eq("and the package is reported present", result.present, ["fontawesome5"]);
  check("tlmgr never ran", !guest.seen.some((c) => c.includes("tlmgr")), JSON.stringify(guest.seen));
  check("nor mktexlsr, nor the map registration",
        !guest.seen.some((c) => c.includes("mktexlsr") || c.includes("pdftex.map")), JSON.stringify(guest.seen));
  check("the question is asked of the local tlpdb, inside the chroot",
        guest.seen.some((c) => c.startsWith("chroot") && c.includes(TL_LOCAL_DB)));
}
{
  // A package with a dependency already there: only the missing one is named.
  const repo = new Map([
    ["a", { file: "a.tar.xz", deps: ["b"], tl: true }],
    ["b", { file: "b.tar.xz", deps: [], tl: true }]
  ]);
  const guest = scriptedGuest([
    [/grep -E "\^name /, ["name b", 0]],
    [/tlmgr --no-execute-actions install/, ["", 0]],
    [/mktexlsr/, ["", 0]]
  ]);
  const result = await installFromTl(guest, { names: ["a"], repo });
  const install = guest.seen.find((c) => c.includes("tlmgr"));
  eq("what is installed is what was missing", result.added, ["a"]);
  eq("and what was there is reported as such", result.present, ["b"]);
  check("tlmgr is handed only the missing package",
        /--no-depends-at-all a\b/.test(install) && !/\bb\b/.test(install.split("--no-depends-at-all")[1]), install);
  check("and mktexlsr still follows a real install", guest.seen.some((c) => c.includes("mktexlsr")));
}
{
  // Package names carry dots and pluses; in the pattern they are literal.
  const guest = scriptedGuest([[/grep -E/, ["name l3backend.dev\nname c++prog", 0]]]);
  const found = await installedTl(guest, { names: ["l3backend.dev", "c++prog", "other"] });
  eq("the installed names come back, in the asked order", found, ["l3backend.dev", "c++prog"]);
  const grep = guest.seen.find((c) => c.includes("grep -E"));
  check("a dot and a plus are escaped in the pattern",
        grep.includes("l3backend\\.dev") && grep.includes("c\\+\\+prog"), grep);
}
{
  // The answer has to fit the console's 400-character tail.
  const names = Array.from({ length: 40 }, (_, i) => `package-number-${i}`);
  const guest = scriptedGuest([[/grep -E/, ["", 0]]]);
  await installedTl(guest, { names });
  const greps = guest.seen.filter((c) => c.includes("grep -E"));
  check("a long list is asked in several short questions", greps.length > 1, `${greps.length} greps`);
  check("every name is asked once",
        names.every((n) => greps.filter((g) => g.includes(`${n})`) || g.includes(`${n}|`)).length === 1));
  eq("nothing asked, nothing sent", await installedTl(scriptedGuest([]), { names: [] }), []);
}

console.log("\nfetching containers only for what tlmgr will install");
{
  // The image no longer carries the containers; the caller fetches what the
  // install needs. beforeInstall is told exactly that: the missing packages,
  // after the installed ones are known, before tlmgr runs.
  const repo = new Map([
    ["a", { file: "a.tar.xz", deps: ["b"], tl: true }],
    ["b", { file: "b.tar.xz", deps: [], tl: true }]
  ]);
  const order = [];
  const guest = scriptedGuest([
    [/grep -E "\^name /, () => { order.push("asked"); return ["name b", 0]; }],
    [/tlmgr --no-execute-actions install/, () => { order.push("tlmgr"); return ["", 0]; }],
    [/mktexlsr/, ["", 0]]
  ]);
  let handed = null;
  await installFromTl(guest, { names: ["a"], repo, beforeInstall: async (missing) => { handed = missing; order.push("fetch"); } });
  eq("the hook is handed only the package that is missing", handed, ["a"]);
  eq("after the database is asked and before tlmgr runs", order, ["asked", "fetch", "tlmgr"]);
}
{
  const repo = new Map([["a", { file: "a.tar.xz", deps: [], tl: true }]]);
  const guest = scriptedGuest([[/grep -E "\^name /, ["name a", 0]]]);
  let called = false;
  await installFromTl(guest, { names: ["a"], repo, beforeInstall: async () => { called = true; } });
  check("nothing installed means nothing fetched", !called);
}
{
  const guest = scriptedGuest([[/for f in /, ["has:a.tar.xz\nhas:c++x.tar.xz", 0]]]);
  const present = await archivesPresent(guest, ["a.tar.xz", "b.tar.xz", "c++x.tar.xz", "bad name.tar.xz"]);
  eq("the containers on the disk come back by file name", [...present].sort(), ["a.tar.xz", "c++x.tar.xz"]);
  const sent = guest.seen[0];
  check("asked in the machine's TeX Live repository", sent.startsWith(`cd /disk${TL_ARCHIVE} `), sent);
  check("with the marker made from a shell variable, so the echo cannot answer", sent.includes('echo "has:$f"'), sent);
  check("and a name a shell would split is never sent", !sent.includes("bad name"), sent);
}
{
  const files = Array.from({ length: 40 }, (_, i) => `texlive-package-number-${i}.tar.xz`);
  const guest = scriptedGuest([[/for f in /, ["", 0]]]);
  await archivesPresent(guest, files);
  check("a long list is asked in batches that fit the console's tail", guest.seen.length > 1, `${guest.seen.length}`);
}

console.log("\ninstalling from the TeX Live mirror with tlmgr");
{
  // tlmgr names packages, not files, and the caller has already closed over
  // the dependencies so --no-depends-at-all cannot pull a .ARCH package.
  const repo = new Map([
    ["paracol", { file: "paracol.tar.xz", deps: [], tl: true, maps: false, mapFiles: [] }]
  ]);
  const guest = scriptedGuest([
    [/tlmgr --no-execute-actions install/, ["", 0]],
    [/mktexlsr/, ["", 0]]
  ]);
  const result = await installFromTl(guest, { names: ["paracol"], repo });

  eq("the requested package is what appeared", result.added, ["paracol"]);
  const install = guest.seen.find((c) => c.includes("tlmgr"));
  check("tlmgr is the installer", Boolean(install), JSON.stringify(guest.seen));
  check("it runs with the action hook suppressed, so no updmap is generated",
        install.includes("--no-execute-actions"), install);
  check("it refuses the binary .ARCH packages",
        install.includes("--no-depends-at-all"), install);
  check("it reads the local repository",
        install.includes(`--repository ${TL_CACHE}`), install);
  check("it installs by package name, not by file name",
        !install.includes(".tar.xz") && install.includes("paracol"), install);
  check("it supplies the config.guess stub Alpine's texlive omits",
        install.includes("/usr/share/tlpkg/installer/config.guess") &&
        install.includes("i386-pc-linux-gnu"), install);
  check("mktexlsr runs after the unpack", guest.seen.some((c) => c.includes("mktexlsr")),
        JSON.stringify(guest.seen));
  eq("the archive directory is where the page stages containers", TL_ARCHIVE,
     "/var/cache/tlnet/archive");
}
{
  // A dependency in the mirror is one invocation with the requested package:
  // the same closure installFromRepo applies to apk, with the order reversed
  // so the names a caller asked for lead.
  const repo = new Map([
    ["a", { file: "a.tar.xz", deps: ["b"], tl: true }],
    ["b", { file: "b.tar.xz", deps: [], tl: true }]
  ]);
  const guest = scriptedGuest([
    [/tlmgr --no-execute-actions install/, ["", 0]],
    [/mktexlsr/, ["", 0]]
  ]);
  await installFromTl(guest, { names: ["a"], repo });
  const adds = guest.seen.filter((c) => c.includes("tlmgr"));
  eq("one invocation", adds.length, 1);
  check("the requested package and its dependency are both named",
        /\ba\b/.test(adds[0]) && /\bb\b/.test(adds[0]), adds[0]);
}
{
  // A map-carrying package takes the same fast path the apk repository uses:
  // append the fragment to pdftex.map instead of rebuilding it for an hour.
  const repo = new Map([
    ["font", {
      file: "font.tar.xz", deps: [], tl: true, maps: true,
      mapFiles: ["usr/share/texmf-dist/fonts/map/dvips/font/font.map"]
    }]
  ]);
  const guest = scriptedGuest([
    [/tlmgr --no-execute-actions install/, ["", 0]],
    [/mktexlsr/, ["", 0]],
    [/kpsewhich pdftex.map/, ["/usr/share/texmf-var/fonts/map/pdftex/updmap/pdftex.map", 0]]
  ]);
  await installFromTl(guest, { names: ["font"], repo });
  const register = guest.seen.find((c) => c.includes("kpsewhich pdftex.map"));
  check("the fragment is registered in place", Boolean(register), JSON.stringify(guest.seen));
  check("with its Map line", register.includes("for p in usr/share/texmf-dist/fonts/map/dvips/font/font.map;") &&
        register.includes('echo "Map $b"'), register);
  check("and no full updmap rebuild", !guest.seen.some((c) => c.includes("updmap-sys")),
        JSON.stringify(guest.seen));
}
{
  // The Inria poster's four font packages: five map files. On one line, as
  // the script was, two of them already made 1013 bytes, and the runner
  // refused the command after tlmgr had installed the packages.
  const maps = {
    fontawesome7: ["usr/share/texmf-dist/fonts/map/dvips/fontawesome7/fontawesome7.map"],
    mnsymbol: ["usr/share/texmf-dist/fonts/map/dvips/mnsymbol/MnSymbol.map"],
    inriafonts: ["usr/share/texmf-dist/fonts/map/dvips/inriafonts/InriaSans.map",
                 "usr/share/texmf-dist/fonts/map/dvips/inriafonts/InriaSerif.map"],
    fira: ["usr/share/texmf-dist/fonts/map/dvips/fira/fira.map"]
  };
  const repo = new Map(Object.entries(maps).map(([name, mapFiles]) =>
    [name, { file: `${name}.tar.xz`, deps: [], tl: true, maps: true, mapFiles }]));
  const guest = scriptedGuest([
    [/tlmgr --no-execute-actions install/, ["", 0]],
    [/mktexlsr/, ["", 0]],
    [/kpsewhich pdftex.map/, ["", 0]]
  ]);
  const sent = [];
  const measured = async (command) => {
    sent.push(new TextEncoder().encode(command).length);
    if (sent.at(-1) > MAX_LINE_BYTES) throw new Error(`a ${sent.at(-1)}-byte command reached the console`);
    return guest(command);
  };
  let err = null;
  try { await installFromTl(measured, { names: Object.keys(maps), repo }); } catch (e) { err = e; }
  check("the poster's five map files register without a command past the line", !err, err && err.message);
  const registers = guest.seen.filter((c) => c.includes("kpsewhich pdftex.map"));
  eq("every map file is registered once", registers.flatMap((c) => c.match(/for p in ([^;]*);/)[1].split(" ")),
     Object.values(maps).flat());
  check("and they share one command", registers.length === 1, JSON.stringify(registers));
  check("with no full updmap rebuild", !guest.seen.some((c) => c.includes("updmap-sys")), JSON.stringify(guest.seen));
}
{
  // More paths than one line holds go over several commands, none past it.
  const paths = Array.from({ length: 24 }, (_, i) => `usr/share/texmf-dist/fonts/map/dvips/family${i}/family${i}-variant.map`);
  const guest = scriptedGuest([[/kpsewhich pdftex.map/, ["", 0]]]);
  const result = await registerMapFiles(guest, paths);
  check("many map files register", result.ok, result.output);
  const lengths = guest.seen.map((c) => new TextEncoder().encode(`${c}; echo rc=$?`).length);
  check("over several commands", guest.seen.length > 1, String(guest.seen.length));
  check("none of them past the console's line", lengths.every((n) => n <= MAX_LINE_BYTES), lengths.join(", "));
  eq("each path once, in order", guest.seen.flatMap((c) => c.match(/for p in ([^;]*);/)[1].split(" ")), paths);

  const stopped = scriptedGuest([[/kpsewhich pdftex.map/, (cmd, seen) => seen.length === 2 ? ["needs-updmap", 9] : ["", 0]]]);
  const partly = await registerMapFiles(stopped, paths);
  check("a command that stops is not ok, and the rest are not sent",
        !partly.ok && stopped.seen.length === 2, `${partly.ok} after ${stopped.seen.length}`);

  for (const [what, bad] of [
    ["a path with a space", ["usr/share/texmf-dist/fonts/map/dvips/odd/odd name.map"]],
    ["a path with a quote", ['usr/share/texmf-dist/fonts/map/dvips/odd/odd".map']],
    ["a path too long for a line of its own", [`usr/${"x".repeat(MAX_LINE_BYTES)}.map`]],
    ["no paths", []]
  ]) {
    const untouched = scriptedGuest([]);
    const refused = await registerMapFiles(untouched, bad);
    check(`${what} is left to the full rebuild, unsent`, !refused.ok && untouched.seen.length === 0,
          JSON.stringify(untouched.seen));
  }
}
{
  // The script through a real shell, chroot and kpsewhich stubbed: the loop,
  // ${p##*/}, the markers and the exits are the shell's. Twice, so the
  // second run proves it appends nothing again. The fragments sit under the
  // shell's own working directory, spelled as the shell spells it (WSL's
  // bash and Git Bash disagree about C:).
  const shell = [process.env.RRD_SH, "sh", "bash", "dash"].filter(Boolean).find((sh) => {
    const probe = spawnSync(sh, ["-c", "command -v grep >/dev/null && echo ok"], { encoding: "utf8" });
    return !probe.error && /ok\s*$/.test(String(probe.stdout));
  });
  if (!shell) {
    console.log("  SKIP  no POSIX shell here to register maps on");
  } else {
    const dir = mkdtempSync(join(tmpdir(), "rrd-maps-"));
    const sh = (input) => spawnSync(shell, [], { cwd: dir, encoding: "utf8", input }).stdout;
    try {
      const root = sh("pwd\n").trim();
      const setup = [
        "mkdir -p bin frags",
        `printf '%s\\n' '#!/bin/sh' 'case "$1" in pdftex.map) echo ${root}/pdftex.map;; updmap.cfg) echo ${root}/updmap.cfg;; *) exit 1;; esac' > bin/kpsewhich`,
        "chmod +x bin/kpsewhich",
        "printf 'base map\\n' > pdftex.map",
        "printf 'Map existing.map\\n' > updmap.cfg",
        "printf 'fa7 row\\n' > frags/fontawesome7.map",
        "printf 'mn row\\n' > frags/MnSymbol.map"
      ].join("\n") + "\n";
      sh(setup);
      const stubs = `export PATH="${root}/bin:$PATH"\nchroot() { shift; "$@"; }\n`;
      const real = async (command) => sh(`${stubs}${command}\n`);
      const paths = [`${root.slice(1)}/frags/fontawesome7.map`, `${root.slice(1)}/frags/MnSymbol.map`];
      const first = await registerMapFiles(real, paths);
      const second = await registerMapFiles(real, paths);
      const map = sh("cat pdftex.map\n");
      const cfg = sh("cat updmap.cfg\n");
      check("a real shell registers both fragments", first.ok, first.output);
      check("and again, as a no-op", second.ok, second.output);
      eq("each fragment is appended once, behind its marker", map.split("\n").filter(Boolean),
         ["base map", `% tex-repo: ${paths[0]}`, "fa7 row", `% tex-repo: ${paths[1]}`, "mn row"]);
      eq("and each Map line recorded once", cfg.split("\n").filter(Boolean),
         ["Map existing.map", "Map fontawesome7.map", "Map MnSymbol.map"]);
      const missing = await registerMapFiles(real, [`${root.slice(1)}/frags/absent.map`]);
      check("a fragment that is not there stops the script", !missing.ok, missing.output);
    } finally {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* left in tmp */ }
    }
  }
}
{
  const repo = new Map([
    ["paracol", { file: "paracol.tar.xz", deps: [], tl: true }]
  ]);
  const guest = scriptedGuest([
    [/tlmgr --no-execute-actions install/, ["TLPDB: cannot find package paracol", 1]]
  ]);
  let err = null;
  try { await installFromTl(guest, { names: ["paracol"], repo }); } catch (e) { err = e; }
  check("a tlmgr failure is a MountError", err instanceof MountError);
  check("with tlmgr's own words kept", err && /cannot find package/.test(err.output), err && err.output);
  check("and no mktexlsr runs after it", !guest.seen.some((c) => c.includes("mktexlsr")));
}
{
  const repo = new Map([
    ["apk-only", { file: "apk-only.apk", deps: [] }],
    ["tl", { file: "tl.tar.xz", deps: [], tl: true }]
  ]);
  const guest = scriptedGuest([]);
  const refusals = [
    ["an empty request", { names: [], repo }],
    ["no repository index", { names: ["tl"] }],
    ["an unknown name", { names: ["missing"], repo }],
    ["a malformed name", { names: ["not a name!"], repo }],
    ["an apk entry", { names: ["apk-only"], repo }]
  ];
  for (const [label, options] of refusals) {
    let err = null;
    try { await installFromTl(guest, options); } catch (e) { err = e; }
    check(`refused before anything ran: ${label}`, err instanceof Error, String(err));
  }
  eq("nothing was sent for any refusal", guest.seen, []);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
