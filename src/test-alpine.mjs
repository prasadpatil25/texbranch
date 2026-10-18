// Tests for putting a distribution on the disk, against a scripted guest.
//
// The fake guest echoes each command and wraps it at eighty columns, the way a
// real serial console does, so the exit-status protocol is exercised rather than
// assumed.
//
// Run with: node src/test-alpine.mjs

import {
  isInstalled, release, unpack, prepare, release_, inside,
  useLocalRepository, addLocal, installFromRepo, installed, bootstrap, stage, installPackages, RELEASE
} from "./guest/alpine.js";
import { MountError, MISSING, UNKNOWN } from "./guest/fs.js";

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

/** A guest whose disk state changes as commands run. */
function livingGuest({ hasRelease = false } = {}) {
  const state = { hasRelease, mounts: new Set(), repositories: null };
  const run = scriptedGuest([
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
  check("dev is bound from the outer guest rather than created",
        guest.seen.some((c) => /^mount --bind \/dev \/disk\/dev/.test(c)),
        JSON.stringify(guest.seen.filter((c) => c.includes("dev"))));

  // These stack like any other mount, so a second boot must not pile them up.
  const again = await prepare(guest);
  check("preparing twice mounts nothing again",
        again.mounted.every((m) => m.alreadyMounted), JSON.stringify(again.mounted));

  const { released } = await release_(guest);
  eq("and they come down innermost first",
     released, ["/disk/dev", "/disk/sys", "/disk/proc"]);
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
        register.includes('frag="/usr/share/texmf-dist/fonts/map/dvips/fontawesome5/fontawesome5.map"; test -r "$frag"'),
        register);
  check("its Map line is recorded in updmap.cfg when it is not already there",
        Boolean(register) && register.includes('grep -qxF "Map fontawesome5.map" "$cfg"'),
        register);
  check("and the fragment is appended to the map file once, behind a marker",
        Boolean(register) &&
        register.includes('grep -qF "% tex-repo: usr/share/texmf-dist/fonts/map/dvips/fontawesome5/fontawesome5.map" "$pd"') &&
        register.includes('{ echo "% tex-repo: usr/share/texmf-dist/fonts/map/dvips/fontawesome5/fontawesome5.map"; cat "$frag"; } >> "$pd"'),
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
}
{
  // Unpacked, but the binaries will not run: wrong architecture, or a musl
  // loader that is not where the binaries expect it.
  const guest = scriptedGuest([
    [/test -f \/mnt\//, ["", 0]],
    [/test -f \/disk\/etc\/alpine-release/, ["", 0]],
    [/^cat \/disk\/etc\/alpine-release/, ["3.20.10", 0]],
    [/mount \| grep -q/, ["", 1]],
    [/^mount -t|^mount --bind/, ["", 0]],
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

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
