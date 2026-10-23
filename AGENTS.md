# AGENTS.md

Instructions for working in this repository. Read this before touching code.
`README.md` explains what the project is and how to run it by hand; this file is
the operating manual: what the invariants are, how to verify a change, and the
things that have already gone wrong once.

## What this is

A browser-native Linux VM whose disk is committed into a git repository. Pure
ESM, no build step, no bundler, no dependencies except v86 (and CodeMirror under
`vendor/`). The committed code is what runs. The engine (`src/`) does not know
what a browser is; the browser apps live in `app/`.

## Repository map

```
src/core/         sync engine: machine.js (the protocol), chunker, manifest,
                  objectid, governor (rate limiting), lease, publish, bisect, crypto
src/host/         adapter.js (the Host contract + capabilities), github.js,
                  gitlab.js, forgejo.js, device-flow.js, index.js (createHost)
src/device/       the five-operation device contract + memory.js and nbd.js;
                  prefetch.js (fetching the image's first reads ahead)
src/guest/        driving a guest shell: runner, control (client), fs, alpine, net
src/net/          the tab's TCP/IP stack and the allowlisted outbound gateway
src/tex/          project.js (the project lane), files.js (workspace), compile,
                  log, packages, profile (image geometry), synctex, editing
                  (editor bookkeeping, scan diffs), maindoc (main document),
                  viewer (PDF viewer layout, zoom, search), assist (completion,
                  outline, word count, spellcheck exclusions), history (versions,
                  line diffs), lint (chktex), syncplan (which lane syncs when),
                  wasm (Tectonic XeLaTeX), busytex (BusyTeX pdfLaTeX),
                  preamble (a document's preamble dumped as a format)
src/ui/           terminal renderer and keyboard mapping
src/analysis/     measurement harnesses behind the paper's tables (some need tokens)
app/tex.html+tex.js    the LaTeX app (the main thing being built)
app/index.html+app.js  the older general app (blank Alpine machine, Serve/Repo panels)
app/idp.js        test identity provider: public signing key, do not trust
net-sw.js         service worker that serves a machine; at root so it can claim root
guest/            kernel + initramfs sources (init, build.mjs) for the machines
spikes/tex/       TeX image pipeline: prepare.mjs, tlnet.mjs (the TeX Live 2026
                  mirror index/local tlpdb/archives), build-image.mjs,
                  warm-image.mjs (records the image's first reads),
                  boot-state.mjs (the machine saved at its prompt),
                  pack-image.mjs (the image as zstd parts, booted when current); busytex.mjs
                  fetches the BusyTeX packs; busytex-extra/ holds the two LPPL
                  files, extras/ the APKs for the font pack
texs/             sample documents baked into the TeX image's /project
tools/            bridge.mjs (loopback reach into a machine), fake-github.mjs
traces/, spikes/*.csv   captured measurements; do not regenerate casually
vendor/           redistributed third-party material; see NOTICE, keep licenses;
                  vendor/tex-wasm/ is the WASM TeX engine and its offline
                  assets (bundle, packs, fonts), see its NOTICE
paper/            the manuscript, gitignored, under review -- never publish or move it
```

## Environment and commands

- Windows + PowerShell 7 is the development environment (the shell documented in
  the README is Unix-style; translate when needed).
- Node 20+ (developed on 22). Python 3 only to serve.
- Serve the project: `python serve.py --open` -- port 8000 is the app, port 8001
  is machine origins. The mass of the app is at `/app/tex.html`. The page must be
  served (it imports `../src` and `../vendor` by relative path); opening the HTML
  from disk will not work.
- Syntax check an edited file: `node --check <file>`. For `app/*.js` that
  proves nothing: with no `package.json`, Node 22 exits 0 on a `.js` file
  that has ESM `import`s even when it does not parse (a `"\usepackage"`
  string passed it). Check a copy renamed to `.mjs` instead. `src/` is
  covered by the suites, which import it as ESM.
- Rebuild the guest initramfs after editing `guest/init`: `node guest/build.mjs`.
- Rebuild the TeX image after changing `spikes/tex/`:
  `node spikes/tex/prepare.mjs` (fetches the 3.24 APKs, ~350 MB, gitignored),
  `node spikes/tex/tlnet.mjs` (fetches the TeX Live 2026 mirror, ~1 GB,
  gitignored; `--dry-run` and `--reuse` help), then
  `node spikes/tex/build-image.mjs`. The build bakes the mirror's tlpdb,
  local tlpdb, owner map and repo index (not its containers, which the page
  fetches from `spikes/tex/tlnet/archive/` on first use), so a missing TL
  package installs with `tlmgr` and no internet. It ends with three steps,
  each also runnable alone after a rebuild: recording what a boot and first
  compile read (`warm-image.mjs`), saving the machine at its prompt
  (`boot-state.mjs`, writes `boot-state.zst`), and packing the image into zstd
  parts (`pack-image.mjs`, writes `image/parts/`). image.json carries all
  three records plus the index digests, and the page uses each only when it
  names this build.
- Build the BusyTeX assets: `node spikes/tex/busytex.mjs` downloads 498 MB and
  unpacks 637 MB beside the image (gitignored), verifies the pinned SHA-256,
  copies the two LPPL extras and builds `busytex/extra/texmf.tar.gz` (Lato and
  Font Awesome 5) from the tracked `spikes/tex/extras/*.apk`. The page's WASM
  pdfLaTeX lane needs them; a checkout with the TeX image can still run every
  other lane without them.
- Tokens are read from the environment only, never from arguments. Nothing loads
  the root `.env` automatically. Its `GITHUB_TOKEN` has been stale in the past;
  for GitHub work prefer `gh auth token` (see "Verifying against a real host").
- Never print, echo, or commit a token.

## Tests

Every suite is a standalone file, run directly:

```
node src/test.mjs            # one suite
Get-ChildItem src/test*.mjs | ForEach-Object { node $_.FullName }   # all of them
```

Each prints `N passed, 0 failed` and exits non-zero on failure. There is no
shared test library: each file defines its own `check(name, ok, detail)` /
`eq` / `same` helpers and a header comment saying why the suite exists. Follow
that shape when adding one. Current state: 39 suites, 2680 assertions, no
network, no tokens (`test-fake-github.mjs` self-skips with a reason when there
is no POSIX shell; `test-tex-wasm.mjs` reads the vendored archives from disk).

Rules that keep the suites meaningful:

- **Assertion counts are exact on purpose.** Host-facing tests assert request
  counts (`host.requestCount`, `requestsPerCommit`, literals like "7 requests").
  If you add or remove a host call anywhere in a commit/sync path, grep for
  every count assertion (`requestCount`, `requests`, `cost`, `N+`, `+ 3`) and
  update them -- a stale count is a failing test, not a rounding error.
- Fakes mirror real host behavior, including the unpleasant parts (GitHub
  replacing the tree, a missing ref costing one request and not two, CAS
  rejecting stale parents). When you learn a real-host behavior, change the
  fake to match before changing the test expectation.
- Run the affected suites plus the full sweep before claiming a change is done.
  If you touched `src/core/`, `src/host/`, or `src/tex/`, run everything.

## The invariant that matters most: two lanes, one branch

A user's branch holds two independent writers:

- the **machine lane**: `manifest.json` + `objects/...` (chunk objects), written
  by `src/core/machine.js`;
- the **project lane**: `project/...` (the user's source files as ordinary
  blobs), written by `src/tex/project.js`.

**Every commit in either lane must carry the other lane's entries.** GitHub
replaces the whole tree with the files a commit lists, so a commit that forgets
the other lane deletes it. This is not hypothetical: branch 19 died because a
project commit listed only `project/` files, the tree became exactly those five
files, and boot refused it with *"is not a machine: there is no manifest.json
in it"* (`app/tex.js`; the same check exists in `app/app.js`). The inverse had
not bitten yet but is equally real: a machine commit would delete `project/`.

Mechanics (`src/host/adapter.js` capabilities, `src/host/github.js:20`):

- `replaceTree: true` on GitHub: the tree is exactly the file list, so a writer
  that shares the branch lists the foreign lane's paths as `skipUpload` entries
  (path + existing blob id, no bytes). `src/tex/project.js` `foreignEntries()`
  and `src/core/machine.js` `_branchCarry()` implement the two directions.
- `replaceTree: false` on GitLab/Forgejo: the batch commit inherits the previous
  tree, so there is nothing to carry, and the code must not read a tree for it.
- Costs on GitHub (exact, from the E2E): a project save is N+6 requests
  (2 resolveRef + 1 tree read + N blobs + tree + commit + ref); a steady machine
  sync is also N+6 where N is dirty chunks + manifest; establishing costs N+4
  (the ref check is a single 404). On a batch host each is one request.
- The publish lane (`src/core/publish.js`, ref `<branch>-site`) never shares a
  ref with a machine. On a `replaceTree` host it reads the existing tree and
  marks unchanged paths `skipUpload` (bytes not sent, id carried); a republish
  that changes nothing reads the ref and the tree and makes no commit. On batch
  hosts it does not read a tree at all. `src/analysis/publish-cost.mjs` models
  the adapter (a fake that stores `skipUpload` bytes would hide re-uploads).
- Do not "fix" this by passing `base_tree` to the GitHub API: the machine lane
  deliberately deletes objects by omission (GC), and `base_tree` would undo it.

When you add any new writer of a branch (a new lane, a migration, a repair
script), carry the other lane's entries and add it to `src/test-tex-project.mjs`,
whose `ReplacingHost` is shaped like the host that ate branch 19.

## Concurrency invariants (machine lane)

- GitHub's ref update is fast-forward-only: that is the compare-and-swap
  (`casRef`). A losing sync replays through `_resolveConflict` (load theirs,
  rebase, retry). GitLab and Forgejo report `casRef` too, each by a measured
  mechanism: GitLab refuses an update whose manifest `last_commit_id` moved
  (check-then-act, so two writers arriving together can both pass); Forgejo
  requires the replaced blob's sha on every batch and locks the ref with it.
  The lease remains the app-level hold on all hosts.
- `_branchCarry()` follows the current head only when the branch's manifest id
  is our own (`this._manifestObjectId`) -- i.e. the head moved because another
  lane (the project) committed. If the manifest is someone else's, it keeps
  `parent: this.head` so the fast-forward check rejects and the conflict path
  decides. Do not weaken this to "always follow the head": two machine writers
  would silently rebase and lose a device's writes.
- A machine is held by a lease on `<branch>-lease` (`src/core/lease.js`); tabs
  renew every 4 minutes, expiry is 10. `LeaseKeeper` does the renewing: a
  failure is retried every 30 s and reported, a `LeaseError` means the lease
  is lost and the tab stops syncing. Holder names come from
  `uniqueHolderName()`, which asks the other tabs over a BroadcastChannel: a
  duplicated tab inherits its original's sessionStorage, name included, and
  without the check both tabs held one lease. `sync()` refuses without a lease when
  one was given. Real branches (`18`, `19`, ...) may be held by a user's open
  tab; do not force-push or rewrite user branches casually.
- GitHub's ref reads are eventually consistent: a resolve moments after a push
  can still answer the head that push replaced. It bit both lanes separately
  on real branches. The project lane: the machine lane had just pushed in the
  same sync, the commit parented on the stale head, the update 422'd, and the
  one replay resolved the same stale value and 422'd too, so no project commit
  landed and the edit stayed dirty. The machine lane: at boot the project
  adopt commits seconds after the machine establishes, the next sync's read
  answered the pre-adopt head, and the 422 replay re-read it again and threw
  the raw 422 at the user. Both replays therefore poll until the read differs
  from the parent the 422 disproved (`settledRef()` in `src/tex/project.js`,
  `_settledRef()` in `src/core/machine.js`, which load() and `_branchCarry()`
  both read through once a conflict is in flight); `staleReads` on the test
  hosts models the lag. One read that follows nothing settles instantly, so
  the poll costs a single ordinary resolve outside a conflict. On a refusal
  from a read that will not settle, the old behavior stands: throw, keep the
  dirty set, retry next sync. The browser compounds the lag: Chrome's HTTP
  cache answered a ref read for up to 60 s, so hosts are created with
  `bypassCache: "reads"` (the default), sending GETs with `cache: "no-store"`.
- A request that gets no response at all (the browser's TypeError, "Failed
  to fetch") is asked again up to three times when that is safe: any GET,
  and the content-addressed writes marked `retryOn5xx` (blobs, trees). The
  first request of an idle sync is a ref read on a connection minutes old,
  and one dropped read used to fail the sync with the browser's bare words.
  A commit, a ref update or a lease write is not asked again -- no answer may
  mean it landed -- and the error names the method, host and path
  (`unanswered()` in `src/host/adapter.js`, `err.network`). A failed
  background sync is a warning, and the planner re-arms its idle timer
  (`failed()` in `src/tex/syncplan.js`), so it is tried again unprompted.

## The TeX app (the thing being built)

`app/tex.html` + `app/tex.js`, served at `/app/tex.html`. One page = one tab =
one machine (a v86 emulator), the disk committed to a branch the user picks.

Boot, in order: resolve the branch; if it exists, read tree + manifest and
hydrate the disk from the chunk objects; pull `project/` files into the guest's
`/project` over 9p (`pull()` reads the disk's copies back in one `tar -c`,
hashes them in the page, and fetches and writes only the files whose blob id
differs from the tree's -- after a hydration from the same commits, usually
none; it used to fetch every file in sequence and write each with its own
command on every boot. Where the disk and `project/` disagree, either can be
the newer: a project commit can fail after its machine commit landed (the
disk then holds the edit, and overwriting it lost one), and the branch moves
without the disk too (a GitHub web edit, a merge). So the disk carries a
record of the project files it last matched (`BASE_PATH`,
`/var/lib/rrd/project-base.json`, outside the project), which the page
writes just before every machine sync captures the disk
(`recordProjectBase()`, `recordBase()`), and the pull reads it in the same
`tar -c` as the files and compares three ways: a `project:` head still means
the tree wins (the project lane read the disk after the capture); otherwise
a file whose tree id is still the record's changed only on the disk and is
kept and marked dirty (`kept`), one whose disk id is still the record's
changed only on the branch and is written, and one changed on both sides is
kept and named in `conflicts`, since the branch's copy survives in its
history and the disk's nowhere else. A file the record names and the tree
does not was removed on the branch, and goes from the disk if unchanged
there. A disk with no record falls back on the head's message: the machine
lane's own (`MACHINE_MESSAGE`) keeps the disk's copies, anything else lets
the tree win. Keeping the disk under every non-`project:` head, as at first,
reverted web edits. The record is written only when the index changed since
the last one, and costs one 256 KiB chunk over the edit it rides with
(measured on the guest, four of four rounds; creating it, once per machine,
cost the smoke's second sync three; at the disk root it would cost two). `resolveRef()` returns the head's `message` for this,
from the answer it already reads). A file on the disk that neither the tree
nor the record names was made on this disk since it last matched the branch
(saved before a project commit that never landed, or made behind the
editor); the first scan of a session is a baseline that marks nothing, so
boot marks it dirty itself (`newOnDisk()`) -- with a record and under a
non-`project:` head only, since without a record it could be one the branch
deleted. A pull that **fails** leaves the index empty and unknown
(`state.project.known`), and the project lane is then off for the session:
`commitProject()` refuses, because from an empty index it sends the
workspace as the whole project, which on GitHub replaces `project/` with
it. The machine lane still syncs, and the next boot finds the session's
edits newer on the disk. If the branch exists but has no project files and the
workspace is non-empty, adopt them (the commit message is *"project: initial
import from the machine"*). Adoption is gated on the branch **existing** -- a
fresh branch must let the machine establish first, or the first commit would be
project-only and the tree would be wrong from birth -- and on a pull that
succeeded: a failed pull also leaves the index empty, and adopting then
replaced the branch's `project/` with the disk.

Saving: compile writes into `/project` in the guest. The two lanes sync at
different speeds (`src/tex/syncplan.js`): an edit commits the project lane
after 15 s; the machine lane follows after 2 minutes idle, when the tab is
hidden, or on Sync/Switch -- a full sync runs machine then project. A
project-only commit needs the branch to exist (`machine.head`; otherwise it
would be born without a manifest) and the lease vouched for by the keeper
(it does not read the lease itself); failing either, it is a full sync. `isBuildOutput()` in `src/tex/project.js` filters LaTeX build
artifacts by suffix (compound extensions like `.synctex.gz`, `.run.xml`
included). `pdfa.xmpi` is deliberately **not** filtered: it is generated once
but is user-editable metadata and belongs in the history. `doSync` runs one at
a time (`state.syncQueue`): the debounced autosave and the Sync button would
otherwise overlap two syncs on one branch. Note the order in `doSync` is
machine-then-project despite the sentence above -- both are in the same call.

Cross-document pointers (`\Sref`/`\Mref` in the texs/rrd pair) read
`xref-*.tex`, generated by `src/tex/xref.js` from the *other* document's
`.aux`: no number of pdflatex passes can produce them. The chain rebuilds them
around each compile -- a stale dependency's document is compiled first (one
level deep), and the compiled document's labels are written out for its
readers afterwards; a run with errors writes nothing. The reader's own source
supplies the file name and the namespace (`\InputIfFileExists{xref-N.tex}`
and the `xr@P@#1` before it), so the "main" alias resolves to the document
that points back -- also beside a project's own `main.tex`, the starter a
new project begins with or a document of the user's. Names alone handed the
supplement's "main" to that file: the supplement was built against labels it
never asks for, the main text's compile wrote it nothing, and every `\Mref`
printed ??. With more than one candidate (the document a probe names, and
those that point back), the reader's own source decides: the keys it hands
the namespace's macro (`\Mref{sec:loop}` reads `xr@M@sec:loop`) are labels,
and the candidate defining the most of them wins; with no key to go by, the
named document, as before. One resolver (`resolve()` in `src/tex/xref.js`)
answers both directions, what a compile writes and what its reader waits
for. An xref file counts as current only when it is newer than its
document's source **and** its first line names that document's `.aux`
(`xrefFresh()`): a file another document wrote under the same name was
otherwise taken for current and kept its wrong numbers. Do not make passes change to chase `\Sref` warnings: they
are not rerun-fixable, only data-fixable.

The guest has `rrd` (a shell script over wget, baked onto the TeX disk) for
`status`, `url`, `serve`, `unserve`, `sync`, `publish` -- `publish` writes the
site to `<branch>-site` as ordinary files, a separate lane again, never the
machine's ref.

Missing packages are installed from the TeX Live 2026 mirror:
`autoInstaller()` (`app/tex.js`) resolves the missing file through `owner.map`,
and `installFromTl()` (`src/guest/alpine.js`) runs `tlmgr --no-execute-actions
install --repository /var/cache/tlnet --no-depends-at-all`, then `mktexlsr`.
The image bakes the mirror's index (tlpdb, local tlpdb, owner map, repo.json)
but not its 1548 containers: they were 1.1 GB of a 2.5 GB disk with ~300 MB
left free, and already `.tar.xz`. Right before tlmgr runs, its
`beforeInstall` hook hands the page exactly the packages being installed;
`archivesPresent()` asks the guest which containers are on the disk, and the
rest are fetched from `spikes/tex/tlnet/archive/` on the app's origin (no
internet), staged into `/var/cache/tlnet/archive`, and kept there. A machine
from an image that baked them finds them all present.
`tlmgr` needs `/usr/share/tlpkg/installer/config.guess`, which the Alpine
`texlive` APK omits; the image builder and `installFromTl` plant the 33-byte
`i386-pc-linux-gnu` stub. A package that carries map fragments gets them
appended to the installed `pdftex.map` in place; only a lookup failure pays for
`yes 2>/dev/null | updmap-sys --syncwithtrees && updmap-sys`.

Two stages find what to install (`src/tex/compile.js`). Before the first pass,
the imports and font families of the whole project -- every `.tex`, `.sty` and
`.cls` at any depth, scanned by one guest grep (`importLines()` in
`src/tex/files.js`), plus the main document read whole -- are planned and
installed, minus any package or class the project ships itself (a résumé's own
`altacv.cls` is not replaced by TeX Live's). After each pass, a `File ... not
found` in the log is installed and the pass rerun, up to 3 rounds; that catches
what packages pull in transitively. Scanning only the main document used to
leave an `\input` chapter's import to the log loop, one failed pass per
package, since nonstop TeX stops at the first missing file.

**Nothing already installed is installed again.** `installFromTl()` asks the
local tlpdb (`/usr/share/tlpkg/texlive.tlpdb`, `installedTl()`) first and runs
tlmgr and `mktexlsr` only for what is missing; `added` lists only those. The
owner map keeps naming a package after it lands, so before this every compile
of a document importing fontawesome5 spent 63 s on tlmgr being told "package
already present" (first install 96 s); measured after: 0.1 s, and a whole
second compile 4.3 s.

The engine menu (machine/WASM, `#engineKind`) picks where a compile runs.
WASM has two lanes: pdfLaTeX runs BusyTeX (`src/tex/busytex.js`), XeLaTeX runs
Tectonic (`src/tex/wasm.js`). Tectonic is loaded once per session from
`vendor/tex-wasm/` (engine, bundle, 10 packs, and an addons archive of fonts
and packages from the TeX image and the tracked Lato APK -- all offline).
BusyTeX's engine, worker and TL2026 data packs live beside the TeX image in
`spikes/tex/image/busytex/` (gitignored, 636 MB; `node spikes/tex/busytex.mjs`
builds them). The page loads only `texlive-extra` (341 MB): the release's
three packs are tiers, and every path in `texlive-basic` and
`texlive-recommended` is also in extra (`PACKS` in `src/tex/busytex.js`; the
suite checks it against the unpacked release). The packs' own loaders cache
them in IndexedDB (`EM_PRELOAD_CACHE`), so only the first session downloads;
the page starts that load in the background after boot when the tab's
choice is WASM pdfLaTeX (`preloadBusytex()`). Those packs omit collection-publishers, collection-science and
Lato from collection-fontsextra, so `IEEEtran.cls` and `algorithm2e.sty` are
layered in from `spikes/tex/busytex-extra/`, and Lato (plus the machine's Font
Awesome 5, which the packs do carry) from the tracked TeX image APKs in a
generated `extra/texmf.tar.gz`; a project's own copy wins. The machine still holds
the project; both WASM lanes read and write files through the same 9p share
helpers as the VM chain, so the viewer, lanes and history do not know which
engine ran. Four Tectonic behaviours are load-bearing and easy to break: it
honors `pdftex.map` (and dies on an entry whose `.enc` is missing, which is why
`map-extra.map` -- T1 psnfss rows, xy-pic rows -- is appended to the bundle's
map and `t1-wgl4.enc`/`8r.enc` ship in the addons); the map must never name
`ptmrc8t`/`ptmbc8t` themselves -- they are small-caps virtual fonts, and a
physical row under the VF name silently renders lowercase (measured on fqdoa
against the machine's PDF; map the raw constituent `ptmr8r`-family with
`8r.enc` instead, as the image's own updmap map does); addons must not
overwrite bundle files (first file wins, project files are added last); and a
failed compile poisons a reused engine, so every pack is loaded before the
first compile. It truncates a jobname at the last dot, so dots become
underscores and outputs are written back under the project's name.

Tectonic's fontconfig cannot see the virtual filesystem, so a font named by
family (`\setmainfont{Lato}`) fails unless it is mapped: `fontspec.cfg` in the
addons maps Lato to the shipped TTF files, and the project's own copy of a file
still wins because project files are added last. The addons also carry
extsizes, pdfx/xmpincl and their dependencies, with two load-time patches:
pdfx gets the constant creation date it otherwise only gets with shell escape,
and it loads xmpincl at top level because current kernels refuse a package in a
group. `psdextra.def` must be the version matching the bundle's hyperref -- a
stale one is a hard error -- so `src/test-tex-wasm.mjs` compares them.

No shell-escape under WASM. Tectonic has no biber; BusyTeX ships the biber
assets but this lane sends `biber: false`, so a `backend=biber` project falls
back to bibtex8 and prints undefined citations. Neither WASM lane builds xref,
so \Sref/\Mref projects print ?? there. `tools/smoke-tex.mjs --busytex`
compiles through Tectonic, BusyTeX and the machine; `--resume` adds the
`texs/resume` document and compiles it through the machine, BusyTeX and
Tectonic, which needs Lato and Font Awesome 5 in both WASM lanes.

Compiling fqdoa through Tectonic and the machine (the parity check the SC fix
came from) shows the remaining gap is the engine core, not the assets: same
page count, same fonts, same text; but Tectonic's XeTeX-core microtype uses
the xetex def while the machine's pdfTeX uses the pdftex def, so a rare line
breaks differently and long documents can shift pagination in the last few
pages (fqdoa: pages 11-13 by ~6 lines); there is also a constant ~0.09pt
page-origin offset and ligature glyphs are absent from xdv-written ToUnicode
maps, so text extraction without visual loss drops "ffi" and friends. Do not
chase these with map or package pins -- microtype 3.1a vs 3.2d was measured to
change nothing. BusyTeX is pdfTeX, so it has none of that gap: on fqdoa it
matches the machine page for page (13/13 identical extracted text, identical
line counts and column bounds, sampled glyph positions 0.00 pt apart; the PDF
is 730,242 B against the machine's 734,518 B).

Dev loop: there is no HMR. After changing anything under `app/`, the user
reloads the page. A machine that is mid-session keeps its state on the branch,
not in the tab, but the tab holds the only device -- closing it before syncing
loses the dirty set by design (that is what Save is for).

## Booting the page in a browser

The suites never boot a machine, and two bugs reached a real tab because of it
(a setTimeout called off its window; a token header fetch refused). After a
change to `app/` or anything the page drives, run the smoke test:

```
node tools/smoke-tex.mjs            # in-memory GitHub (tools/fake-git-host.mjs)
node tools/smoke-tex.mjs --real     # github.com: GITHUB_TOKEN + RRD_REPO=owner/repo
node tools/smoke-tex.mjs --busytex  # the above, plus the BusyTeX pdfLaTeX lane
node tools/smoke-tex.mjs --resume   # the above, plus the Lato/Font Awesome resume
node tools/smoke-tex.mjs --install  # plus tlmgr installing fontawesome5 from the mirror
```

It serves the repo with Range support, boots the page in headless Chrome from
the local TeX image, edits, waits for the autosave lanes, compiles through the
machine and Tectonic, syncs and opens history, checking the branch after each
step; then it reloads the page and boots the same branch again, the only boot
that hydrates an existing machine, and checks that every chunk came from the
browser's copy, the project pull rewrote and kept nothing and read the disk's
record of the project files, and the edits survived; a file made behind the
editor before the reload is owed to the branch and sent, and nothing else is.
A third boot makes its pull fail and checks that nothing is committed at boot
and an edit reaches only the machine lane; a fourth finds that edit newer on
the disk and commits it.
`--busytex` adds a BusyTeX compile (about 340 MB of packs, loaded in the tab);
it needs `node spikes/tex/busytex.mjs` to have run. `--resume` implies
`--busytex` and also uploads `texs/resume` and compiles it. `--real` uses a throwaway
`opencode-smoke-*` branch and deletes it (and its `-lease`) at the end. It needs
`spikes/tex/image/tex-disk.img` and Chrome (`CHROME` to override the path).
It ends with a `timings` block -- boot click-to-running, the first and second
machine compile click-to-PDF beside the chain's own total and pass times, and
the Tectonic compile. Those are the numbers a boot or compile change is judged
by; the host's load moves them by tens of percent, so compare runs made on a
quiet machine, not one with an image build running.

## Boot and compile time

Measured, so do not undo these without measuring again:

- **The runner wakes on output.** `makeRunner({ onOutput })` is told when the
  console moves; polling is only the fallback. A guest round trip was 126 ms
  at the old 120 ms poll and is ~40 ms now, and boot and a compile each make
  dozens. The page wires it through `consoleWatchers` in `app/tex.js`.
- **A command is finished when its marker line and the prompt after it have
  arrived** (`ended()` in `src/guest/fs.js`; the same rule in `runnerFlush`).
  Read as soon as output lands, `/rc=\d/` matched `rc=1` while the `27` of a
  127 was still on the wire, and returning before the prompt let it land in
  front of the next command's echo, which `stripEcho` then could not remove.
  Terminal-panel commands run in a chroot subshell, so a user's `PS1` never
  reaches the outer shell whose `~% ` prompt this waits for.
- **The disk mounts `noatime`.** Under relatime the first read of a file last
  read a day ago rewrites its inode; on an image older than a day every
  compile dirtied an inode block per TeX file it opened, all uploaded by the
  next sync (smoke syncs went from 7 chunks to 4-5).
- **Boot does not rewrite `/etc/apk/repositories`** on an installed disk
  (`bootstrap()`); a repeat `ensureChroot()` only remounts proc/sys/dev.
- **`guest/init` has no `sleep 1`.** `loglevel=1` keeps kernel chatter off the
  console; three boots sat at a clean prompt for 3 s afterwards.
- **The install index** comes from `owner.map`/`repo.json` beside the image when
  `image.json`'s `index` digests match them (`diskIndex()`), is parsed once
  when the served TeX Live index is identical, and loads in the background as
  soon as boot finishes (`autoInstaller()` caches the promise). It used to be
  4.7 s inside the first compile: 4.5 MB copied through the share, then the
  same bytes fetched and parsed again.
- **The engine is warmed after boot** (`alpine.warmEngine`, `warmEngine()` in
  the page): one pass of a one-line document in a tmpfs over the chroot's
  `/run`, so nothing reaches the disk. A cold pass is 2-2.5x a warm one, and the
  difference is execution (v86 compiling the guest's hot code, page faults),
  not I/O: with every chunk pre-cached the cold pass was still 7.1 s against
  3.0 s, and `cat`-ing its inputs first saved under a second. A compile or a
  terminal command stops the warm-up (`stopWarmup()`) instead of waiting.
- **The browser keeps a copy of the chunk objects** (`src/core/objectcache.js`,
  IndexedDB `rrd-objects`; `cache` on `Machine`). Every host GET skips the HTTP
  cache (`bypassCache`, for the refs), so every boot downloaded the branch's
  whole live set again, one rate-limited request a chunk. An object's id is
  its git hash, so a copy under that id cannot go stale: hydration looks there
  first and keeps what it fetched (after `verifyChunk`), a sync keeps what it
  committed, and a reboot here downloads only what changed elsewhere --
  measured in the smoke's second boot, 5 of 5 chunks from the copy, none
  downloaded. Every hit is re-hashed against its id, so a damaged store costs
  a request, never a wrong chunk, digests or not. The objects are the stored
  bytes (ciphertext on an encrypted machine). It is a hint: a failing store
  or no IndexedDB is a machine without it. LRU eviction to a quarter of the
  origin's quota, at most 2 GiB, after a hydration or a sync, never during.
  The bookkeeping (`put`, `touch`, `trim`) is not awaited by hydrate or sync.
- **The image's first reads are prefetched.** `spikes/tex/warm-image.mjs`
  (run at the end of `build-image.mjs`) records which chunks a boot and a
  first compile read -- 145 chunks, 36 MB, 138 sequential requests -- into
  `image.json` as `warm`. The page fetches them in four parallel range
  streams while the kernel boots and hands them to v86's
  `buffer.handle_read`, which never overwrites a cached block, so hydration
  and guest writes always win (`src/device/prefetch.js`,
  `src/test-prefetch.mjs`). Locally this saves little; at 40 ms of latency it
  is over 5 s of the first compile. A warm chunk the branch's manifest
  covers whole is not prefetched (`skip` in `prefetchRanges()`): hydration
  brings it from the host and overwrites it, so the image's copy only took a
  stream. Boot has the manifest from the peek before the prefetch starts.
- **The image bakes `09-texlive.conf` and runs `fc-cache -s`**, so the first
  XeLaTeX/LuaLaTeX compile neither scans ~20 MB of TeX fonts nor writes caches
  onto the user's disk; `ensureTexmfFontconfig()` writes only when absent.

- **Share files are dropped by the emulator.** After the guest copies into or
  out of `/mnt`, `dropShare()` (`src/tex/files.js`) unlinks the file through
  v86's `fs9p.DeleteNode` rather than a guest `rm` -- one round trip less per
  read, write, list and scan. Share names are unique per call; an emulator
  without `fs9p` (the suites' fakes) gets the `rm` as before.

- **Earlier passes are not run in draft mode -- measured and rejected.** One
  warm pdflatex pass, best of two, on the new image: fqdoa 148.1 s full,
  147.6 s without SyncTeX, 138.4 s with `-draftmode` and no SyncTeX (7%); the
  journal sample 28.3 s full with ±15% run-to-run noise, draft mode's best 10%.
  The chain cannot know a pass is the last until it has run, and guessing
  wrong costs a whole extra pass, so a saving under 10% never pays for the
  risk. `spikes/tex/compile-cost.mjs` prices the same variants.
- **A between-passes tool owes a pass only when its output moved**
  (`runTools()` in `src/tex/compile.js`). `prepare()` clears `.idx`, `.glo`,
  `.acn`, `.nlo` and `.bcf`, so makeindex, makeglossaries, nomencl and biber
  run on every compile that uses them; their outputs (`.ind`, `.gls`, `.acr`,
  `.nls`, `.bbl`) are left alone, so pass 1 already typeset the previous
  compile's. The outputs are digested before the tools run and after
  (`toolState()`), and only a changed or undigested output forces the next
  pass -- latexmk's test. It used to force one whenever a tool ran: a whole
  extra pass on every compile of an indexed document. **The digests travel
  through the share, never the console** (`scriptOutput()` in
  `src/tex/files.js`: a script in the share, its answer written back there).
  The first version had each tool's own command print its outputs' digests
  before running (`{ md5sum ...; makeindex ...; }`): the console tail is 400
  characters, the tool's banner pushed the digests out, every output counted
  as moved, and the pass was owed anyway -- always for makeglossaries and
  biber, for makeindex once the job name passed ~10 characters (on the
  guest, a 30-character job name: 2 passes before, 1 after). The same script
  reads the glossaries a document declares from its `.aux`
  (`\@newglossary{name}{log}{read}{written}`), so the symbols option's
  `.slo`/`.sls` and a document's own `\newglossary` are run and compared,
  where only `.gls`/`.acr` were. The image has **no makeglossaries** (perl
  is there), so a glossaries document's tool exits 127 on the machine.
- **Many files reach the disk as one tar archive** (`apply()` in
  `src/tex/files.js`, `tar()` in `src/tex/archive.js`); restoring a version
  uses it. Measured on the guest, thirty small files: 2.7-5.0 s as one
  `write()` each, 1.4-1.9 s as a script of thirty `cp`s in one command, and
  0.1-0.45 s as one archive and one `tar -x`. The cost was each file's read
  through 9p (~45 ms; a local `cp` is ~5 ms), not the console round trip, so
  batching commands alone does not get there. Keep `-m` (files take the time
  of their writing, to the nanosecond; the archive's whole second would let
  two same-size rewrites in one second look unchanged to `scan()` and
  `readProject()`) and `-o`. Busybox reads the GNU long-name entries `tar()`
  writes for paths over 100 bytes. The restore also reads its blobs eight at
  a time (`readBlobs()` in `src/tex/history.js`), outside the guest lock.
  Names travel as UTF-8 both ways: in the archive, and on the console since
  the runner sends commands as UTF-8 bytes (`toWire()` in
  `src/guest/runner.js`). Before that, `serial0_send()` wrote each code unit
  as one byte, so `résumé.tex` reached the guest as Latin-1 and `论文.tex`
  not at all, the share listed it as `r�sum�.tex`, and one file could exist
  under two names. The line limit is in those bytes. Busybox `ls` prints
  non-ASCII bytes as `?`; listings use `find`, which does not.
- **The WASM lanes read only what changed** (`readProject()` in
  `src/tex/files.js`). Both used to `list()` the project and `read()` every
  file on every compile -- a test -f and a cp each, two round trips a file,
  about 3 s for a forty-file project before the engine started. Now one
  `scan()` (the same two round trips as `list()`, with each file's size and
  nanosecond mtime) decides which files to re-read; the rest come from a
  cache keyed by the emulator, shared by Tectonic and BusyTeX, and a deleted
  file drops out of it. A rewrite that keeps size and mtime (`touch -r`,
  `cp -p`) is not seen -- make's trade. Both engines copy what they are
  given (Tectonic into WASM memory, BusyTeX through a `postMessage` with no
  transfer list), so the cached buffers are never detached; keep it that way.
- **The TeX tree is not trimmed for start-up -- measured and rejected.** Every
  engine, bibtex or makeindex process pays ~0.4 s of kpathsea start-up, but
  `kpsewhich -var-value TEXMFDIST` (no index search) costs the same as a real
  lookup and `ls-R` is 688 KB: the cost is the process and `texmf.cnf`, not
  the size of the tree. Nor is `texmf.cnf` itself the cost: `kpsewhich
  --version` is 75 ms, `-var-value` 537 ms, and the same with a copy of the
  file stripped of its comments (306 of its lines left) 511 ms.
- **Where a pass goes, and what does not help -- measured.** A warm pass of
  `texs/journal` (3 pages, 28-48 s on one host, so compare in rounds): about
  1.2 s of start-up (0.1 s the process, 0.5-0.75 s kpathsea, 0.35-0.5 s
  inflating the format), the preamble 55-70%, page 1 (fonts, images, title)
  most of the rest, pages 2-3 and the PDF's end about 1 s each. Run in
  rounds, none of these moved a pass beyond the noise: SyncTeX off,
  SyncTeX uncompressed (`-synctex=-1`), `\pdfcompresslevel=0` or `=1`.
  Passes also speed up over a long session, which swamps a before/after
  run in sequence: in one 20-minute Node session fqdoa's passes went 198,
  153, 112, 122, 116 s and then 25 s, the journal's 67, 53, 50 and then 26
  and 13 s. Plausibly V8 tiering up the emulator's WebAssembly (not yet
  measured); either way, alternate the variants and compare rounds.
- **The preamble is dumped as a format and loaded instead of read**
  (`src/tex/preamble.js`, `buildPreamble()`/`usablePreamble()` in the page,
  `format` in `compile()`). On fqdoa the preamble was 32.0 s of a 121.0 s
  pass; mylatexformat (in the image) dumps it once in 38.7 s, and a pass that
  loads it ran 87.5-92.2 s with the same 13 pages. Rules that keep it safe:
  pdflatex and latex only (XeTeX cannot dump fontspec's fonts); job names
  TeX would split are skipped; the format lives in a tmpfs over the chroot's
  `/run`, never on the disk, so it never rides a sync and is rebuilt once per
  session; it is built in the background after a clean compile (stoppable,
  like the warm-up), never inside one; it is used only while the preamble's
  text, the compiler and every project file the dump read (`-recorder`,
  size + nanosecond mtime, one md5 in the guest) are unchanged; and a pass
  that fails with it is rerun without it -- clean then means the format is
  dropped and that preamble is never dumped again this session. **The
  document's own `.tex` is not one of those files**: the dump reads it only
  up to `\begin{document}`, whose text is compared as text. Counted with the
  rest at first, every save of the body refused the format, and the dump was
  not redone (same preamble), so the format served only a recompile with no
  edit -- the smoke test compiles twice without one and never saw it. A
  project file the preamble reads that changed is a new dump now, not a
  format held but refused for the rest of the session.
  Formats sit in the tmpfs **uncompressed** (gzip beside the preamble's
  dump, for the browser): TeX reads either through zlib's gzread, and
  inflating was a third of start-up -- `pdflatex '\stop'` 1.16 s from the
  stock 2.1 MB format, 0.83 s from a 7.7 MB uncompressed copy. Without a
  preamble format a pass loads the stock format's uncompressed copy
  (`plainBase()`, made once a session after the warm-up; `baseFormat` in
  `compile()`; the starter's pass 1.86 → 1.48 s best of four, medians ~2.7 →
  ~2.05 s), checked each compile against the stock file's size and mtime.
  **A format that worked is kept in the browser** (`formatStore()`,
  IndexedDB `rrd-formats`, keyed by endpoint, repository, branch, job and
  compiler; at most three) once a compile has loaded it cleanly and its dump
  took over 8 s, and the next session's first compile restores it
  (`restoreFormat()`: a signature over every file the dump read, the
  distribution's, the engine and the base format included, then the gzip
  inflated in the page and written across whole). Measured on fqdoa (216
  files, a 6.0 MB gzip): 9.6 s, 8.0 s of it a `stat` a file; one `stat` for
  all 217 files (`xargs -0`, `filesSignature()`) took 0.5 s against 10.3 s,
  so about 2 s now, to save the preamble's 32 s. Not every preamble
  survives a dump: the journal sample's dumps, then fails every pass that
  loads it with "Unknown color stack number 1" -- pdfTeX makes colour stacks
  at run time and a format does not keep them, gzip or not. So only a format
  that worked is kept, and a refusal is kept as well; otherwise each session
  would dump, restore and fail it again.

- **A boot on the image restores a saved machine instead of booting the
  kernel** (`spikes/tex/boot-state.mjs`, `bootState()` in `src/tex/profile.js`,
  `fromState` in the page). The kernel was 4.4 s of wall clock in Node and
  5-11 s in Chrome, and none of it depends on the branch: the guest does not
  touch `/dev/sda` before the page mounts it. v86 saves memory sparsely, so a
  1 GiB machine at its prompt is ~50 MB of state, 24 MB as zstd, and restores
  to a working prompt in 0.7 s (cold boot on the same host: 7.8 s). Rules:
  restored only when image.json's `state` names this page's v86 build
  (`vendor/v86/VERSION`; a dump-format mismatch is fatal inside v86's init),
  memory and disk size, on the served image, and the file is served at its
  recorded size (v86 retries a missing file forever); the page then sets the
  guest clock (`date -s @now` -- it reads the save otherwise) and writes fresh
  bytes into `/dev/urandom`. v86 restores inside its own init, in the turn that
  builds the disk, so hydration and the prefetch -- which the restore's
  `set_state` would wipe from the block cache -- always come after it. The
  builder proves the state restores (prompt, clock, 9p share) before writing it.
- **The image is served as zstd parts** when image.json's `parts` names this
  build's digest (`pack-image.mjs`, run at the end of the build; `use_parts`
  in the page). **Every part-file read goes through `guardPartReads()`**
  (`src/device/v86.js`): libv86's part-file buffer copies a fetched part into
  its answer *before* `handle_read` keeps the written blocks, so a part holding
  some writes but not cached whole was read back with the image's bytes --
  hydration's 256 KB chunks in 1 MB parts, and blocks ext2 allocates without
  reading, both hit it. Shown on real libv86 (`Aa`): unguarded, a read of a
  written block returned the image's bytes; guarded, the write. Do not remove
  the guard without that check. The prefetch reads through the buffer's own
  `get()`, so it works for raw and part-file buffers alike. Two more things
  about parts, both measured: **v86 splits the part URL at the first dot that
  reaches the end** (`/\.[^\.]+(\.zst)?$/`, leftmost match), so the relative
  `../spikes/...` URL became `.-0-262144./spikes/...` -- every part 404'd,
  v86 retried forever, and the BIOS's first disk read never returned (Node
  hid it: the probe used a dot-free absolute path). The page hands v86 a
  path-absolute URL and uses parts only when `.zst` is its only dot. And
  parts are 256 KiB, the page's chunk size: the warm set costs 11.0 MB of zstd
  as 256 KiB parts, 22.1 MB as 1 MiB parts, 32.3 MB as raw ranges.

What was left before the saved state was the kernel itself. `initcall_debug`
puts `populate_rootfs` (the initramfs gunzip) at ~1 s and `serial8250_init` at
~0.25 s as the largest initcalls; an uncompressed initramfs and
`8250.nr_uarts=1` measured within the host's noise and were not adopted, and
with the saved state they only matter to a blank-disk boot. Boots that took
6-7 s longer in Node all coincided with other heavy work on the host.

## Verifying against a real host

Offline tests are the requirement for every change; real-host runs are how the
offline tests earn trust. Recipe that worked (GitHub):

1. `$env:GH_TOKEN = (gh auth token)` -- do not touch `.env`, do not print it.
2. Point a script or throwaway exercise at a branch named `opencode-*`. Never
   `main` and never a user branch like `18`, `18-site`, `19`.
3. Prefer a real `Machine` + `MemoryDevice` against `createHost("github", ...)`
   for the machine lane and `project.commit()` for the project lane, and assert:
   tree paths after each commit, request deltas, no `conflict-detected` event.
4. Delete the ref when done:
   `gh api -X DELETE repos/<owner>/<repo>/git/refs/heads/<branch>`.
5. `gh api repos/<owner>/<repo>/commits/<ref>` is the read-only way to inspect
   live branch state (message, parents, tree).

The credentialed analysis harnesses (`src/analysis/batch-commit.mjs`,
`cas-probe.mjs`) write real data and spend real rate limit; the README says how
to shrink them. Use a repo you do not mind filling with junk.

## Style and conventions

- Module headers are prose that explain why: what was measured, what was
  rejected, what it costs. Inline comments mark decisions, especially surprising
  ones, with the reason. Keep that style; do not add comments that restate code.
- ES modules, relative imports, no dependencies. Do not add one without a
  conversation; everything so far was done with the platform.
- Tests live in `src/test-<topic>.mjs`; new functionality gets assertions, and
  regression fixes get a suite that fails without the fix (see
  `src/test-tex-project.mjs` for the shape).
- Do not commit unless asked. Do not reformat or "clean up" code you are not
  changing. Do not touch `paper/` or `vendor/`.
- Line endings: `.gitattributes` normalizes text; CRLF warnings on Windows are
  normal. `.sh` stays LF.
- Branch `19` history note: it was force-reset to its machine commit
  (project-only head `004b0c49` discarded) after the carry bug; its chunks were
  empty so nothing was lost. If you see odd `opencode-*` branches on the remote,
  they should have been deleted; cleaning them up is safe.

## Known gaps (do not rediscover these)

- Batch hosts (GitLab/Forgejo) cannot create a parentless commit, so compaction
  on them is refused by the engine (`orphanCommit: false`) rather than faked:
  dropping history there means deleting and recreating the branch, which is a
  different, non-atomic operation. Deleting files is no longer a gap -- both
  adapters send `action: "delete"` for the `removed` list, riding with the
  manifest in the last commit so the tree never lacks a live object.
- The boot "-site" publish lane and the machine lane must never share a ref.
- No biber. The prepared Alpine 3.24 image and its rootfs ship no biber
  package for x86, so it cannot be installed from the baked mirror either.
  Documents that need it are detected and told to use `backend=bibtex`.
  Getting it means adding biber (and its Perl dependencies) to the image.
- The BusyTeX lane ships biber assets but does not wire them (`biber: false`),
  so a biblatex `backend=biber` project under WASM pdfLaTeX falls back to
  bibtex8 and prints undefined citations. Xref is VM-only under both WASM
  lanes.
- The image has no chktexrc. chktex runs on built-in defaults, so three of its
  checks that misfire on correct LaTeX are switched off (`src/tex/lint.js`).
- `spikes/tex/image/` (including `image.json`, `parts/`, `boot-state.zst`,
  `busytex/` and `busytex-assets.tar.gz`) and `spikes/tex/tlnet/` are
  gitignored; a deployment that serves the TeX app needs them present beside
  the page -- `tlnet/archive/` above all, since the image no longer carries the
  containers a package install needs. Rebuilding the image without rerunning
  `boot-state.mjs` and `pack-image.mjs` is safe: their records name the old
  build's digest or size, and the page falls back to booting the raw image.
- The served APK index under `spikes/tex/repo/` is gone. Do not reintroduce a
  second runtime index beside the TeX Live mirror: a machine built before the
  mirror keeps its own baked APK index, and merging an old index only offers
  stale packages.
