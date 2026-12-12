// Tests for the terminal Shell's apk (src/guest/apk.sh), run through a real
// POSIX shell against a stand-in apk and alpine-repos.
//
// The TeX image configures no apk repository, and `apk add python3` was "no
// such package" until one knew to run alpine-repos first. The wrapper runs
// it the first time a command needs Alpine's package lists, and must leave
// everything else alone: a package given as a file, `del`, `info`, and every
// command once a repository is configured. A failure to reach the mirror
// (the internet off) must stop there, with alpine-repos's own status.
//
// Run with: node src/test-guest-apk.mjs

import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

let passed = 0, failed = 0;
function check(name, ok, detail = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`); }
}

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPT = readFileSync(join(here, "guest/apk.sh"), "utf8");

let shell = null;
for (const sh of ["sh", "C:/Program Files/Git/bin/sh.exe", "C:/Program Files/Git/usr/bin/sh.exe"]) {
  const probe = spawnSync(sh, ["-c", "command -v grep >/dev/null && echo ok"], { encoding: "utf8" });
  if (probe.stdout && probe.stdout.trim() === "ok") { shell = sh; break; }
}

if (!shell) {
  console.log("  SKIP  no POSIX shell with grep here to run apk.sh on");
} else {
  const dir = mkdtempSync(join(tmpdir(), "rrd-apk-"));
  try {
    // The script's two fixed paths, pointed into the test's folder; the shell
    // sees it as a POSIX path when the test runs on Windows' Git Bash.
    const posix = (path) => {
      const out = spawnSync(shell, ["-c", 'cd "$1" && pwd', "sh", path], { encoding: "utf8" }).stdout.trim();
      return out || path;
    };
    const root = posix(dir);
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const repos = `${root}/repositories`;
    const offline = "# packages install from files on this disk; no repository is configured\n";
    const write = (name, text) => { writeFileSync(join(bin, name), text.replace(/\r\n/g, "\n")); chmodSync(join(bin, name), 0o755); };
    const apk = SCRIPT.replace("REAL=/sbin/apk", `REAL=${root}/bin/realapk`).split("/etc/apk/repositories").join(repos);
    // A package named "missing" fails, as apk does for one it cannot find.
    write("realapk", '#!/bin/sh\necho "REAL: $*"\ncase "$*" in *missing*) exit 1 ;; *interrupt*) kill -INT $PPID; exit 130 ;; esac\n');
    const reposWorks = `#!/bin/sh\necho ALPINE-REPOS\necho "https://mirror/main" > ${repos}\napk update\n`;
    const reposFails = "#!/bin/sh\necho \"apk could not reach Alpine's mirror.\"\nexit 1\n";
    // The test's output is a pipe; `tty` stands the script's terminal test in
    // for the Shell's port.
    const run = (command, { configured = false, reachable = true, tty = false } = {}) => {
      write("apk", tty ? apk.replace("[ -t 1 ]", "true") : apk);
      writeFileSync(join(dir, "repositories"), configured ? "https://mirror/main\n" : offline);
      write("alpine-repos", reachable ? reposWorks : reposFails);
      const result = spawnSync(shell, ["-c", `PATH="${root}/bin:$PATH"; ${command}; echo "rc=$?"`], { encoding: "utf8" });
      return (result.stdout || "") + (result.stderr || "");
    };

    let out = run("apk add python3 py3-pip");
    check("the first apk add with no repository sets Alpine's up, then installs",
      /setting up Alpine's repositories first/.test(out) && /ALPINE-REPOS[\s\S]*REAL: update[\s\S]*REAL: add python3 py3-pip/.test(out) && /rc=0$/m.test(out), out);
    out = run("apk add nano", { configured: true });
    check("with one configured, apk add goes straight to apk", out.trim() === "REAL: add nano\nrc=0", out);
    out = run("apk update");
    check("apk update alone is alpine-repos's own update, not a second one",
      (out.match(/REAL: update/g) || []).length === 1 && /rc=0$/m.test(out), out);
    out = run("apk search gnuplot");
    check("search needs the lists too", /ALPINE-REPOS[\s\S]*REAL: search gnuplot/.test(out), out);
    out = run("apk add --allow-untrusted ./local.apk /tmp/x.apk");
    check("a package given as a file needs no repository", out.trim() === "REAL: add --allow-untrusted ./local.apk /tmp/x.apk\nrc=0", out);
    out = run("apk add ./local.apk nano");
    check("but a file and a name together do", /ALPINE-REPOS[\s\S]*REAL: add \.\/local\.apk nano/.test(out), out);
    for (const command of ["apk del nano", "apk info", "apk --version"]) {
      out = run(command);
      check(`${command} reads only the disk and goes straight through`, out.trim() === `REAL: ${command.slice(4)}\nrc=0`, out);
    }
    out = run("apk add gnuplot", { reachable: false });
    check("a mirror it cannot reach stops there, with alpine-repos's status and words",
      /could not reach Alpine's mirror/.test(out) && !/REAL: add/.test(out) && /rc=1$/m.test(out), out);

    // The page's own OSC after a change that worked, which starts the
    // machine's sync at once (src/ui/screen.js, PAGE_OSC).
    const SIGNAL = "\x1b]7701;installed\x07";
    const START = "\x1b]7701;installing\x07";
    const ENDED = "\x1b]7701;install-ended\x07";
    out = run("apk add nano", { configured: true, tty: true });
    check("an install says it started, then that it worked, after apk's own output",
      out === `${START}REAL: add nano\n${SIGNAL}rc=0\n`, JSON.stringify(out));
    for (const command of ["apk del nano", "apk upgrade", "apk fix"]) {
      out = run(command, { configured: true, tty: true });
      check(`so does ${command}, which changes the disk too`, out.includes(SIGNAL) && /rc=0$/m.test(out), JSON.stringify(out));
    }
    out = run("apk add missing", { configured: true, tty: true });
    check("one that failed says it ended, not that it worked, and keeps apk's status",
      out.startsWith(START) && out.includes(ENDED) && !out.includes(SIGNAL) && /rc=1$/m.test(out), JSON.stringify(out));
    out = run("apk add interrupt", { configured: true, tty: true });
    check("Ctrl+C in the middle of one still says it ended",
      out.startsWith(START) && out.includes(ENDED) && !out.includes(SIGNAL) && /rc=130$/m.test(out), JSON.stringify(out));
    out = run("apk add gnuplot", { reachable: false, tty: true });
    check("so does one whose repositories could not be set up, the setup counted in it",
      out.startsWith(START) && out.includes(ENDED) && /rc=1$/m.test(out), JSON.stringify(out));
    for (const command of ["apk info", "apk search nano", "apk update"]) {
      out = run(command, { configured: true, tty: true });
      check(`${command} changes nothing installed, and says nothing`, !out.includes("\x1b") && /rc=0$/m.test(out), JSON.stringify(out));
    }
    out = run("apk add nano", { configured: true });
    check("nor into a pipe or the Console, which are not a terminal", !out.includes("\x1b"), JSON.stringify(out));
    out = run("apk add python3", { tty: true });
    check("the first install, through alpine-repos, tells it too",
      /ALPINE-REPOS[\s\S]*REAL: add python3/.test(out) && out.includes(SIGNAL), JSON.stringify(out));

    // The applet past apk's own options: keyed on $1, `apk -U add` and
    // `apk --no-cache add` set up no repository and told the page nothing.
    out = run("apk -U add python3", { tty: true });
    check("apk -U add is an add: the repository first, the options kept, the page told",
      /ALPINE-REPOS[\s\S]*REAL: -U add python3/.test(out) && out.includes(SIGNAL) && /rc=0$/m.test(out), JSON.stringify(out));
    out = run("apk --no-cache add nano", { configured: true, tty: true });
    check("so is apk --no-cache add", out === `${START}REAL: --no-cache add nano\n${SIGNAL}rc=0\n`, JSON.stringify(out));
    out = run("apk -X https://mirror/edge/testing add nano", { configured: true, tty: true });
    check("an option's value is not taken for the applet", out.includes("REAL: -X https://mirror/edge/testing add nano") && out.includes(SIGNAL), JSON.stringify(out));
    out = run("apk --root=/mnt --allow-untrusted add ./local.apk");
    check("a file added past options still needs no repository", out.trim() === "REAL: --root=/mnt --allow-untrusted add ./local.apk\nrc=0", out);
    out = run("apk add -t .build-deps gcc");
    check("a virtual package's name is not a package to look up, its packages are", /ALPINE-REPOS[\s\S]*REAL: add -t \.build-deps gcc/.test(out), out);
    out = run("apk -q del nano", { tty: true });
    check("apk -q del goes straight through and tells the page", !/ALPINE-REPOS/.test(out) && out.includes(SIGNAL), JSON.stringify(out));
    out = run("apk -v info");
    check("and apk -v info straight through, saying nothing", out.trim() === "REAL: -v info\nrc=0", out);
    out = run("apk -U update");
    check("apk -U update alone is alpine-repos's own update", (out.match(/REAL: /g) || []).length === 1 && /rc=0$/m.test(out), out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
