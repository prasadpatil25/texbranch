# AGENTS.md

Instructions for working in this repository. Read this before touching code.
`README.md` explains the app (TeXBranch) to its users, and `docs/repo-as-root-disk.md` the
engine and its measurements and how to run them by hand; this file is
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
                  gitlab.js, forgejo.js, device-flow.js (GitHub's device
                  sign-in, for the bridge and the page alike), signin.js
                  (the relay signin.json names for the page's hostname),
                  session.js (renewing a sign-in that expires, across tabs),
                  exchange.js + renew-sw.js (the renewal's request, made by a
                  service worker so it outlives the page),
                  index.js (createHost); each host also shares: sharing(),
                  invite(), removeAccess(), invitationsToMe() (GitHub's)
src/device/       the five-operation device contract + memory.js and nbd.js;
                  prefetch.js (fetching the image's first reads ahead)
src/guest/        driving a guest shell: runner, control (client), fs, alpine, net;
                  latex-rain.sh, the terminal's game, alpine-repos.sh, apk
                  pointed at Alpine's repositories, and apk.sh, the Shell's
                  apk, which runs alpine-repos the first time, and beep.sh,
                  the Shell's beep, its tones played by the page (busybox
                  ash, put on the shell's PATH in memory by the page);
                  shellhold.js, what a sync stops of the Shell and the keys
                  it holds back meanwhile
src/net/          the tab's TCP/IP stack and the allowlisted outbound gateway
                  (the older app's); bridge.js, the TeX machine's internet;
                  window.js, several segments in flight on v86's TCP
src/tex/           project.js (the project lane), merge.js (the three-way
                  line merge a save of a file both sides changed tries),
                  review.js (comments and suggested changes: the record
                  on `<branch>-review`, threads anchored to quoted text),
                  files.js (workspace), compile,
                  log, hints (what an error means, and the line that fixes
                  it), fixer ("Suggest fix": an error sent to the model the
                  user chose, its edit applied on a click), packages,
                  profile (image geometry), synctex, editing
                  (editor bookkeeping, scan diffs), maindoc (main document),
                  viewer (PDF viewer layout, zoom, search), assist (completion,
                  outline, folding, word count, spellcheck exclusions), history (versions,
                  line diffs), lint (chktex), syncplan (which lane syncs when),
                  busytex (BusyTeX: the WASM pdfLaTeX, XeLaTeX and LuaLaTeX),
                  busytex-worker (its single-file .bcf read, and its files
                  through busytex-cache: this browser's copy), busytex-runs
                  (the engine runs a BusyTeX compile leaves out), busytex-results
                  (each document's last good compile in the tab, kept by this
                  browser: its PDF while nothing changed, and the files the
                  next one starts from), busytex-format
                  (the tab's preamble format, checked before it is used), bibtex8 (pdfTeX's
                  .aux escapes for BusyTeX's BibTeX), biber (BusyTeX's
                  standalone biber runner, used by both compile lanes),
                  preamble (a document's preamble dumped as a format),
                  opentype (what a font file says its family and face are),
                  zip (the project as a .zip, and a .zip into the project),
                  journal (this browser's copy of edits not yet on the branch),
                  projects (the projects page: a branch listing as projects,
                  their helper refs, copy/delete/.zip, the stored sign-in,
                  the `?api=` seam, taken only on this computer),
                  signout (what signing out removes from this browser: the
                  sign-in, the Suggest fix key, the private databases),
                  insert (the editor page's Insert menu: figure, table, lists,
                  math, references, each with what it leaves selected),
                  search (find and replace across the project's files),
                  doi (a DOI's BibTeX entry from its registry, tidied),
                  mathml (a formula as MathML, the math preview),
                  visual (Visual mode's reading of a source: the spans it
                  draws and their markup, and a figure's file as LaTeX
                  finds it),
                  meta (titles, tags, archive and trash, engine and
                  compiler: projects.json on the
                  `rrd-projects` branch), templates (the starter documents a
                  new project can begin from), seed (a new project's first
                  files, handed from the projects page to the editor in
                  IndexedDB; tex.js writes them in place of the starter),
                  assets (where the large files under spikes/tex/ are fetched
                  from: beside the app, or an asset host assets.json names
                  for the page's hostname; IMAGE.url stays the image's name;
                  asset-paths its half without a top-level await, which a
                  service worker may not load),
                  actions (the GitHub engine: a compile run on GitHub's
                  runner by tools/actions/tex-compile.yml, dispatched and
                  followed through the API, its outputs read back from
                  `<branch>-pdf`), glance (a project's files read from its
                  branch before its machine is up, and the last GitHub
                  build's PDF: what the editor shows first), xz (.xz
                  decompression in plain JavaScript, for TeX Live's
                  containers when no machine unpacks them; container-worker
                  runs it off the page's thread), remote (the files the
                  tab's engine asks for while it runs, answered by
                  remote-sw, a service worker beside the compile worker)
src/ui/           terminal renderer (terminal.js, the console) and keyboard
                  mapping; screen.js, the full-screen grid the terminal
                  panel's Shell draws on (xterm's sequences a Linux
                  machine's programs send), and shell.js, its view;
                  beep.js, the Shell's beeps played with WebAudio
src/analysis/     measurement harnesses behind the engine's tables (some need tokens)
app/projects.html+projects.js  the starting page: GitHub sign-in through the
                  bridge or a token (each host's sign-up linked; the
                  token's way folded while GitHub's sign-in is offered,
                  open when it is not or when this browser last came in
                  with a token, `rrd.signinWith`), repository (a first
                  sign-in in a browser is offered to make one, named
                  `latex-projects`, or to open one that already holds
                  projects: `findProjectRepositories()` asks the ten
                  newest and the default-named one for `rrd-projects`;
                  the list is a fold away, open when the repository is
                  chosen again from the project list)
                  (yours / shared with you, or a new private one made there:
                  `createRepository()` on each host, with a first commit),
                  the project list (one project = one branch) with rename,
                  tags, archive, trash, copy, .zip, and new projects blank,
                  from a template or from a .zip; opens
                  editor.html?host=&repo=&branch=[&title=][&seed=], the token
                  kept in this tab's storage (`rrd.auth`; the browser's only
                  when "Keep me signed in" is ticked), never in the URL
app/editor.html+editor-shell.js  the Overleaf-shaped editor: the same tex.js
                  (every id it looks up, `main`'s grid, #panel), with a menu
                  bar, icon rail, layouts, a toolbar and an opening screen
                  around it; the shell only reads the DOM, clicks tex.js's
                  buttons and edits through its CodeMirror view. A new id in
                  tex.js must be added to both pages
app/review.js     editor.html's Review: threads in the PDF pane, highlights
                  in the editor (tex.js takes its extension, "rrd-editor-
                  extensions"), Comment and Suggest in the toolbar
app/visual.js     editor.html's Visual mode: the CodeMirror plugin that
                  draws src/tex/visual.js's spans (its figures asked of
                  tex.js with "rrd-figure")
app/tools.js      editor.html's writing tools: Find in the project, Citation
                  from a DOI, the math preview (its files reached through
                  tex.js, "rrd-project")
app/share.js      the Share dialog, both pages': who can reach the
                  repository, adding and removing them, the project's link
                  (its own markup and styles; tex.js opens it on "rrd-share")
app/tex.html+tex.js    the LaTeX app (the main thing being built); tex.html is
                  the classic page and stays as it is
app/index.html+app.js  the older general app (blank Alpine machine, Serve/Repo panels)
app/idp.js        test identity provider: public signing key, do not trust
net-sw.js         service worker that serves a machine; at root so it can claim root
guest/            kernel + initramfs sources (init, build.mjs) for the machines
spikes/tex/       TeX image pipeline: prepare.mjs, tlnet.mjs (the TeX Live 2026
                  mirror index/local tlpdb/archives), build-image.mjs,
                  warm-image.mjs (records the image's first reads),
                  boot-state.mjs (the machine saved at its prompt),
                  pack-image.mjs (the image as zstd parts, booted when current); busytex.mjs
                  fetches the BusyTeX packs; extras/ holds the Lato and
                  Font Awesome 5 APKs (test-tex-busytex reads Lato's faces from it)
texs/             sample documents baked into the TeX image's /project;
                  local only (ignored, not in the repository: some are
                  personal), so suites that read them skip
                  without them and the smoke tests' --resume, --rrd and the
                  like need them in place
tools/            bridge.mjs (loopback reach into a machine), fake-github.mjs;
                  contrast.mjs (the WCAG contrast audit the smoke tests run);
                  test-all.mjs (every suite, several at a time);
                  smoke-ui.mjs (the pages' races in a browser, 20 s, no
                  machine and no TeX image);
                  actions/tex-compile.yml (the GitHub engine's workflow, the
                  copy the page installs; rrd-compile.previous.yml is the
                  version before the font-scan rule, byte for byte, to copy
                  back over it if the new one misbehaves) and
                  actions-spike.mjs (what it costs);
                  signin-worker/ (the static site's GitHub sign-in relay, a
                  Cloudflare Worker: relay.js, deployed with wrangler)
traces/, spikes/*.csv   captured measurements; do not regenerate casually
vendor/           redistributed third-party material; see NOTICE, keep licenses;
                  fonts/ the pages' fonts (Archivo, IBM Plex), served with the app
                  rather than from Google Fonts, fonts.css their rules
paper/            local only, gitignored -- never publish or move it
```

## Environment and commands

- Windows + PowerShell 7 is the development environment (the shell documented in
  `docs/repo-as-root-disk.md` is Unix-style; translate when needed).
- Node 20+ (developed on 22). Python 3 only to serve.
- Serve the project: `python serve.py --open` -- port 8000 is the app, port 8001
  is machine origins. `--open` opens `/app/projects.html`, the starting page;
  the mass of the app is at `/app/tex.html`. The page must be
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
  unpacks 637 MB beside the image (gitignored) and verifies the pinned SHA-256;
  what the packs lack the page takes from the machine's TeX tree, so nothing
  else is built (a `busytex/extra/` an older run left is removed). Run it from
  PowerShell: Git Bash's GNU tar reads `C:\...` as a remote host. The page's
  WASM pdfLaTeX lane needs it; a checkout with the TeX image can still run
  every other lane without it.
- Tokens are read from the environment only, never from arguments. Nothing loads
  the root `.env` automatically. Its `GITHUB_TOKEN` has been stale in the past;
  for GitHub work prefer `gh auth token` (see "Verifying against a real host").
- Never print, echo, or commit a token.

## Tests

Every suite is a standalone file, run directly:

```
node src/test.mjs            # one suite
node tools/test-all.mjs      # all of them, four at a time
node tools/test-all.mjs xref # those with a word in their name
```

GitHub runs all of them on every pull request and on `main`, on Linux and on
Windows, in a fresh checkout (`.github/workflows/test.yml`), after checking that
the pages' scripts parse. The smoke tests are not run there: they need the TeX
image.

Each prints `N passed, 0 failed` and exits non-zero on failure. There is no
shared test library: each file defines its own `check(name, ok, detail)` /
`eq` / `same` helpers and a header comment saying why the suite exists. Follow
that shape when adding one. Current state: 76 suites, 5441 assertions, no
network, no tokens (`test-fake-github.mjs` self-skips with a reason when there
is no POSIX shell; `test-tex-xz.mjs` compares with the system's `xz` -- Git
Bash has one, PowerShell's PATH usually not -- and without it runs 5 of its
30, skipping the rest with the reason;
`test-tex-biber.mjs` drives a fake worker, and runs the worker script once on
BusyTeX's real biber when its assets are beside the image -- five of the
count, skipped with a reason without them;
`test-guest-apk.mjs` runs the Shell's apk through a POSIX shell, Git's
`sh.exe` when none is on the PATH, skipping without one;
`test-tex-busytex.mjs` plays BusyTeX's pass loop over a fake filesystem;
`test-tex-zip.mjs` reads its archives back with a reader of its own, and with
the host's tar where that reads zips -- Windows' does).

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
  (path + existing blob id, no bytes). `src/tex/project.js` `branchTree()`
  and `src/core/machine.js` `_branchCarry()` implement the two directions.
- `replaceTree: false` on GitLab/Forgejo: the batch commit inherits the previous
  tree, so there is nothing to carry, and a machine or project commit must not
  read a tree for it. (The publish lane reads one for its own reason; see below.)
- Costs on GitHub (exact, from the E2E): a project save is 4 requests
  (2 resolveRef + 1 tree read for the check + one GraphQL
  `createCommitOnBranch`, `commitOnBranch()` in `src/host/github.js`), which
  applies the changes onto the head, so it carries nothing and its
  `expectedHeadOid` is the compare-and-swap (a moved head is `STALE_DATA` in
  a 200, marked `lostRace`). It is used only where it was measured faster
  (`GRAPHQL_COMMIT_BYTES`, 4 MB: 1.2-1.7 s faster per save up to there,
  1 s slower at 8 MB, where parallel blobs win); a larger save, a new
  branch, or a host whose token GraphQL refused (`graphqlCommits` false for
  the session) is REST's N+6 (2 resolveRef + 1 tree read + N blobs + tree +
  commit + ref), and any other GraphQL refusal goes the REST way for that
  save, the head's compare-and-swap keeping it safe. A steady machine
  sync is also N+6 where N is dirty chunks + manifest; establishing costs N+4
  (the ref check is a single 404). **A large one is a chain of GraphQL
  commits** (`_commitInParts()` in `src/host/github.js`): from 8 MB to send
  (`PARTS_FROM_BYTES`, past the governor's burst of twenty blobs), on a
  branch that exists, when the machine says its parent's tree already holds
  every object it carries without bytes (`incremental`), the chunks go up
  4 MB a `createCommitOnBranch` (`PART_BYTES`), each part's
  `expectedHeadOid` the head the part before made, and the manifest and the
  removals ride the last, so the branch never names an object it lacks. The
  parts before it say `sync N: part i of k`, the machine lane's words
  (`MACHINE_MESSAGE`). Measured (`src/analysis/sync-speed.mjs`, three rounds):
  42 MB in 41.9-45.7 s and 14 requests against 64.2-64.7 s and 167; 126 MB
  in 125-167 s against 308-342 s (two runs), 34-38 requests against 489. A
  writer that moves the branch mid-chain is a lost race the machine replays
  (the parts that landed are objects no manifest names, removed by the next
  commit); a part whose answer is lost (5xx, the 499 one run sent, no
  answer) is asked again on the same head, and refused as stale it has
  landed when the head's parent and message are its own; anything else
  GraphQL refuses sends the rest the REST way from the chain's head, the
  chunks the chain committed carried by id (`test-host-github-parts.mjs`,
  against `fake-git-host.mjs`'s `graphqlFaults`). On a batch host each is one request,
  or several when the body is over the host's ceiling (32 MB, our own
  figure): files first in commits that fit, the manifest and the deletions
  in the last, on GitLab and Forgejo alike. Forgejo refused a 46 MB sync on
  every try before it split. A split sync that failed part-way leaves its
  first commits on the branch; the retry's creates for those paths are
  refused, and Forgejo drops the ones the branch holds byte for byte
  (`_notYetThere()`) and sends the rest.
- The publish lane (`src/core/publish.js`, ref `<branch>-site`) never shares a
  ref with a machine. It reads the branch's tree once on every host: a
  `replaceTree` host to carry unchanged paths as `skipUpload` (bytes not sent,
  id carried), a merging host to tell `update` from `create` (GitLab and Forgejo
  refuse a create over an existing path) and to delete a path the site dropped.
  A republish that changes nothing makes no commit, and one on a host without
  parentless commits appends instead of replacing the site's history.
  `src/analysis/publish-cost.mjs` models the adapter (a fake that stores
  `skipUpload` bytes would hide re-uploads).
- The projects record (`src/tex/meta.js`, ref `rrd-projects`) is a branch of
  its own too, holding `projects.json` alone: titles, tags, archived, trashed,
  and where each project compiles (`engine`, `compiler`).
  Nothing about a project is written to the project's branch, and a rename
  changes the record, never the branch (the journal, kept formats and digests
  are keyed by branch name). It commits as the lease does (`replaces`,
  `parent`, `branchExists`) and replays a write refused for a moved head.
  `projectsOf()` hides the ref; `branchProblem()` refuses it as a name.
- A GitHub build (`src/tex/actions.js`) is a third writer, and it never
  touches the project's branch: GitHub's runner checks out `project/`,
  compiles, and force-pushes a parentless commit (`build: <main> ...`) to
  `<branch>-pdf`, replaced by each build. So the runner compiles what the
  branch holds, and the page pushes the project lane first
  (`pushForBuild()` in `app/tex.js`); a tab without the lease builds only
  when it owes nothing. `projectsOf()` hides `-pdf` like `-lease` and
  `-site`, and a delete takes it.
- **A helper is known by its head, not its name alone.** A project named
  `x-review` (made before the suffix was kept for comments), beside a
  project `x`, was hidden from the list, taken as x's comments -- whose
  first write on GitHub replaced its whole tree with `review.json` -- and
  deleted with x. `projectsOf()` now takes a `-lease`, `-site`, `-pdf` or
  `-review` ref for a helper when its head is in that lane's words, for a
  project when its head is in a project's (`project: `, or the machine
  lane's `MACHINE_MESSAGE`), and otherwise by the old rule (its project
  exists). And each writer checks the ref is its own before writing:
  `readReview()` refuses a ref holding anything but `review.json`,
  `Lease.read()` one holding other files (it read as a free lease),
  `publish()` one holding a machine or a project's files alone
  (`isProjectTree()`), and the page asks `pdfRefProblem()` once a session
  before a GitHub build force-pushes `-pdf`.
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
  would silently rebase and lose a device's writes. The one exception: a
  branch with **no manifest at all** and a machine that has not committed
  (`this.head === null`) is a branch only the project lane has written (a
  new project made without its machine), so the first commit follows its
  head and carries its files; there is no machine writer to lose writes to.
  `src/test-tex-project.mjs` checks it on a replacing and a merging host.
- A machine is held by a lease on `<branch>-lease` (`src/core/lease.js`);
  only a machine: a session without one holds none, its saves checked per
  file instead (the TeX app, below). Tabs
  renew every 4 minutes, expiry is 10. `LeaseKeeper` does the renewing: a
  failure is retried every 30 s and reported, a `LeaseError` means the lease
  is lost and the tab stops syncing. Holder names come from
  `uniqueHolderName()`, which asks the other tabs over a BroadcastChannel: a
  duplicated tab inherits its original's sessionStorage, name included, and
  without the check both tabs held one lease. `sync()` refuses without a lease when
  one was given. Real branches (`18`, `19`, ...) may be held by a user's open
  tab; do not force-push or rewrite user branches casually.
- **A tab that closes or crashes keeps its lease** until it lapses: the
  release is a commit, seven requests on GitHub, fired from pagehide, and the
  browser ends the page first. The same project opened in another tab then
  could not sync ("is held by tab-x, not by tab-y") until a reload after the
  lapse. Boot now claims it with `claimLease()`: every holder name a browser
  mints is recorded in its localStorage (`rememberHolder()`), and a lease held
  by one of those that no live tab answers for (`holderAlive()`, the same
  BroadcastChannel claim) is taken over at once. A holder named elsewhere --
  another browser, another device -- is never assumed gone: the page shows a
  notice above the editor (`leaseWaitFor()` in `app/tex.js`, made by tex.js so
  both pages have it) with **Take over** (`acquire({ steal: true })`, asked
  first), starts no sync, answers Sync with why, and claims the lease again
  when it lapses; a keeper that loses its lease waits the same way rather
  than stopping until a reload. `tools/smoke-projects.mjs` drives all three:
  a lapsing device lease, Take over, and a crashed tab's (`Page.crash`).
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

**Opening a project from the URL (editor.html) does not wait for the
machine.** The branch's `project/` is on the branch as files, so
`showGlance()` reads it through the host (`src/tex/glance.js`) and shows the
tree, the main document read-only, and the last GitHub build's PDF when it
is of that document, while the boot below runs unchanged; when the machine
is up, the file being shown reopens from the disk, editable. And **with the
GitHub engine or the tab's engine chosen, an existing machine's project
opens without booting it at all** (`openBranchSession()`, a branch
session; the tab's engine on any host): the editor works on a
copy of the branch's files in the page, a save goes to this browser's
journal and that copy (`diskApply()` and its siblings stand in for the
guest's file calls), the project lane commits it as after a save to the
disk (`pushProject()`, carrying the machine lane as ever), and GitHub or
BusyTeX compiles. A session takes **no lease**: every project commit, a
session's or a machine's, is checked (`commit()`'s `check` in
`src/tex/project.js`): a file whose branch copy is no longer the one this
tab started from -- another tab, another device, a web edit -- is held
back, named in `conflicts`, and asked about above the editor (keep mine,
`force`; take theirs; keep both, mine as `<name>-mine`), while the other
files commit -- **unless the two changed different lines**: the page's
saves pass `merge` (`textMerger()`), which reads the base and the branch's
copy (two requests, only for such a file) and merges the three line by line
(`src/tex/merge.js`); the merge is sent in the same commit and the page's
copy takes it (`takeMerged()`, the open editor in place). Only lines both
changed, an insertion at the same place, or a file that is not UTF-8 text
is asked about. **Others' changes arrive by themselves**: every 30 s while
the tab is shown (and when it is shown again), `takeIncoming()` reads the
head (and the tree when it moved) and takes the branch's copy of each file
this tab has not touched since it last matched. **The check costs nothing
when nothing moved** (`watchBranch()`): on GitHub one listing names the
branch and its helper refs (`headsWithPrefix()`, `matching-refs`), asked
again with its ETag (`conditionalGet()` in `src/host/adapter.js`), and an
authorized 304 is not counted against the rate limit (measured: three left
`X-RateLimit-Used` where it was; an anonymous one counts). The listing goes
to Review too (`rrd-heads`), which reads its record only when its ref moved,
and then not the tree and file when the head is the one it read
(`readReview()`'s `since`). The two checks were six requests every 30 s,
about 720 an hour of 5,000 for a tab left open. A head that moved is
resolved; the project folder's own tree id (`projectTreeId()`, one level of
the root, `readTreeLevel()`) says whether the project moved -- the machine
lane's syncs move the head without it -- and the folder is read alone
(`projectIndexOfTree()`), where the whole tree lists every chunk object.
The page's own commit made on the head it last took moves nothing to read
(`seenAt()`, from `commit()`'s `parent`), and a head it has moved past is
a lagging read, not news; neither shortcut applies while files the last
check left waiting may differ. Taken files are read six at a time; a touched one waits for the
next save, which merges. Whether it is touched is asked in the same hold
of the guest as the write (`takeIncomingFile()`): asked before, a machine
session's write then waited out a compile pass while the reader typed into
the open file, and the branch's text replaced the keystrokes. Saves take the
guest too, so none lands inside the hold; typing during the write itself is
merged when it changed other lines, and otherwise the disk is put back and
the next save merges or asks. A failed check is said once until one works
(offline, it was a warning every 30 s). The head's author goes to the status bar
(`rrd-activity`: "Ana edited 3 min ago" when it was not this account).
Sharing is the host's, per repository (`app/share.js`, the projects page's
Share and the editor's): everyone added can open every project there, as a
writer, since every page needs write access. The project's link carries
where it compiles (engine, compiler, main), as the projects page's links
do; on GitLab, someone who reaches the project through its group is listed
as such and offered no Remove, which the project's own API cannot do. **Comments and suggested
changes** (editor.html's Review, `app/review.js`) are a record of their
own, `review.json` alone on `<branch>-review` (`src/tex/review.js`),
written as the projects record is (read, change by thread id, a refused
write replayed on the newer record), so none reaches `project/`, a .zip or
a build; `projectsOf()` hides the ref (its commits say `review:`), a
delete takes it. A thread is anchored to its quoted text and what surrounds
it, found again by `locate()` as the file moves, and shown detached when
the text is gone (or its file: asked to show it, the list says so at once,
where it waited six seconds for the editor). The list is drawn again when
the record changes, every 30 s while someone else writes; a reply being
typed is kept by thread (`drafts`) with its cursor and the list's scroll,
and unsent text counts for "Leave site?". A read of the record that a
change made here overtook is dropped (`ReviewReads` in `src/tex/review.js`):
one sent before a Resolve landed came back after it, and on github.com the
comment was open again until the next check. A suggestion is one selection and its replacement,
accepted as an ordinary edit in the open file (saved and synced as typing
is), or rejected; Overleaf's keystroke-level tracked changes have no
equivalent. On GitHub the check reads nothing more (the commit reads the
branch's project files anyway); on a merging host it is one tree read. A
session's lease cost eight requests at every open and a commit on
`<branch>-lease` every four minutes, and allowed one editor at a time; and
a session's branch deleted under it is refused (`requireBranch`), not made
again as project files without a machine. BusyTeX then reads the
page's copy (`sessionSource()`, the `source` of its compile) and keeps its
outputs in the page, and a file its packs lack comes from its TeX Live
package's container, fetched from the mirror and unpacked in the page
(`pageTree()`; `src/tex/xz.js`, an xz decoder of our own, run in
`src/tex/container-worker.js` because Lato's container is seconds of work)
where the machine's chroot unpacked it with its xz; a session keeps what it
unpacked, and **so does this browser** (`src/tex/container-cache.js`,
IndexedDB `rrd-containers`, keyed by the mirror index's digest and the
container's name, 512 MiB by least recent use): a new session takes it
back instead of fetching and decoding it again (Lato for the resume in
the smoke test: 26.8 s unpacked, 0.1 s from the copy; the compile 29.7 s
then 1.3 s). A new mirror is a new index digest, so nothing stale is read. There is no machine's TeX tree to ask first, so every such file
is a container, and an engine crash has no machine compile to fall back
on: it says to choose the machine's compiler. **The mirror carries the
image's own packages for this** (`image: true` in repo.json,
`spikes/tex/tlnet.mjs`): it held only what the image lacks, so a package
the image installed and the packs do not carry had no container, and a
session without the machine could not have it -- 602 packages, among them
`algorithms`, `algorithmicx`, `algorithm2e`, `acmart`, `elsarticle`,
`llncs`, `revtex` and `ieeetran`, 27 MB of containers. A compile benchmark
that loads `algorithm` and `algpseudocode` stopped at its first line in
the tab. They are described by `tlpkg/image.tlpdb`, the mirror's tlpdb as
it was when they were first fetched: tlnet replaces a container when its
package changes, 33 of them no longer matched the pinned tlpdb (acmart
among them), and the pinned one cannot move without the image, whose
tlmgr checks the mirror's containers by it. The machine never installs
one (`installSets()` in `src/tex/packages.js`: `installable` leaves them
out, since Alpine put them there and tlmgr's database does not know it);
the tab unpacks them (`unpackable`, `pageTree()` and `machineTree()`).
Without BusyTeX's pack list beside the image, `tlnet.mjs` leaves them out.
**And the engine asks for what it lacks while it runs** (`src/tex/remote.js`,
`src/tex/remote-sw.js`). TeXlyre's kpathsea can fetch a file in the middle
of a run, a blocking `GET <endpoint>/<format>/<name>` from the compile
worker, kept in the engine's memory for the session (a 404 too). Our
endpoint is a service worker beside the compile worker, scoped to
`src/tex/` (the root is `net-sw.js`'s, and a static host sends no header to
widen a scope; a dedicated worker is controlled by the registration its own
URL falls under, so the pages stay uncontrolled). It answers from the same
mirror and index, and keeps what it unpacked in `rrd-containers` under the
same digest, so the page's copies and its own serve each other; anything
else is a 404. Never TeXlyre's server, which would learn every package a
project loads. Without it, a file the source scan cannot predict (a package
a package loads, a font's metrics, an encoding, a Lua module, a load inside
`\IfFileExists`) cost a failed engine run a round, at most three, or was
never asked for at all. Measured: in a spike, the compile benchmark with no
file handed over compiled in one compile, 111 lookups and 34 ms in the
service worker, and Lato's `.tfm`, `.vf`, `.enc` and `.pfb` arrived the same
way (the pack's `pdftex.map` already names TeX Live's fonts); in the page,
`\IfFileExists{algorithm.sty}` loads the package (smoke-tex `--busytex`,
2.0 s). kpathsea asks some formats by bare name (metrics as
`3/Lato-Regular-T1-TLF`), so the lookup tries the format's suffixes
(`FORMAT_SUFFIXES`, the numbers this build uses). A worker's controller is
fixed when it is made, and one made before the service worker was active,
or from a page loaded with Shift+Reload, has none: the worker wrapper asks
the endpoint's `ping` once and hands the engine the endpoint only when the
service worker's header comes back (`remoteAnswers()`), or every lookup of
a compile would reach the network as a 404. The scan before a compile and
the log's rounds stay as they were, for that case and for the machine's
tree, which no service worker can read; what the service worker fetched is
said in the log during a compile (`rrd-texlive-remote`). **The scan stays
for the samples too**, measured with and without the endpoint
(`smoke-tex --resume --rrd --etsii`, and `--no-remote`): every compile was
the same number of compiles and engine runs either way, since the scan had
handed over what each needed (1,834-1,842 files). The rrd paper and the
ETSII template fetched nothing mid-run; the resume fetched simpleicons
under pdfLaTeX (altacv loads it inside `\IfFileExists`, which the scan
does not follow, so the tab now has it as the machine does), and under
XeLaTeX Lato's four `.ttf` files, which the page had handed over already
and which kpathsea does not look for in the project: unpacking Lato's
container in the service worker cost that compile about 3 s. Wall-clock
times moved by more than that between the two runs in both directions, so
only the counts are evidence. The decoder is checked against
`xz -d` byte for byte on every container of the mirror
(`tools/xz-corpus.mjs`; the suite runs a sample). The machine starts when
something needs it (`needMachine()`): the terminal, the machine's own
compiler, Clean there, a word count, a restore from history. The
session's edits are pushed first, so the boot's pull finds them on the
branch and writes them onto the disk (a file "changed only on the branch",
below); the editor is read-only while it boots, and the page is a
machine's from then on, the lease the boot's: the machine's disk is chunks
no check can merge. (When a session held a lease, the boot's own
`uniqueHolderName()` found the session's name taken by the same tab, minted
another, and waited out its own lease, measured on github.com.) **And it
stops again** (`stopMachine()`, "Stop the machine" beside the terminal's
input, offered while the tab or GitHub compiles, and once a session in a
bar above the editor when the engine turns away from a running machine):
it ran until the tab closed, a gigabyte of the tab's memory and the
lease's commit every four minutes for nothing but the terminal. The stop
syncs both lanes first (again, twice at most, when a terminal's scan marked
something between the sync and the check: it refused, two smoke runs of
two) and refuses while anything is still owed, a compile
or a terminal command runs, another tab holds the branch, or the boot's
pull failed (`stopProblem()` in `src/tex/editing.js`); the editor takes no
edit meanwhile (a `changeFilter`). Then the lease is released, the
emulator destroyed with what the boot learned of it (the formats in its
tmpfs, the probe's answers, the file copies), and the page is a branch
session built from the project index the sync left equal to the disk,
its files read by blob id (`sessionFromMachine()`), not from the branch's
ref, whose reads lag the sync's push on GitHub. The open file keeps its
undo history and the PDF stays; a command starts the machine again, a
second boot in the same page. That second boot hung at its first console
command in two of three smoke runs, and passed in three of three once the
runner failed a command whose machine changed (`guest` in `makeRunner()`,
the page's emulator): a command left to the stopped machine held
`serialize()`'s queue for its five-minute timeout. Which command it was was
not caught. The page also builds the emulator with `disable_speaker`: v86's
`destroy()` closes the speaker's AudioContext, and a stopped machine's page
then reported "AudioContext is closed". **The machine has an internet,
on by default** (`src/net/bridge.js`; the switch is in editor.html's
settings, `#internetSlot`, and beside the classic page's terminal input;
the projects turned off are kept in this browser, `tex.internetOff`). It
was off by default, ticked per project (`tex.internet`, no longer read),
and every `apk add` or `wget` failed until the box was found; the owner
chose on, the projects opened being one's own and collaborators'. A
page cannot open a socket, so it is v86's own "fetch" relay: the adapter
answers the guest's ARP and DNS in the page (every name one address),
takes its port-80 connections, and makes each HTTP request a `fetch()`
from the tab, through the gate the page puts in it (`gateNetwork()`,
`bridgeFetch()`). HTTPS does not go through the adapter -- there is no request
to read, and the adapter accepts only port 80 -- so a second listener on the
emulator's bus takes the guest's port-443 connection before v86 resets it,
reads the ClientHello's server_name, and carries the bytes through a WebSocket
relay whose address `tunnel.json` names for the page's hostname
(`src/net/tunnel.js`; the dev relay is `tools/tunnel.mjs`, a Cloudflare Worker
under `tools/tunnel-worker/`). TLS runs end to end between the guest and the
real server: the page sees the ClientHello and ciphertext after it, the relay
sees ciphertext only. The guest has TLS: Alpine's base system carries
busybox `wget`, `ssl_client` (which checks the certificate) and the CA
bundle. Both relays refuse this computer and private networks, and a name
that resolves to either: the dev relay asks its resolver, the Worker asks
DNS-over-HTTPS (`resolveOverHttps()`, it has no resolver), and each
connects to the address it checked, not to the name again. Each relay
also says what it refused: the page sees only a failed WebSocket, and an
Origin left out of the dev relay's `--origin` (the page as `127.0.0.1`
where `localhost` was allowed) looked like a relay that was not running.
Measured in `smoke-projects --https`: `wget https://api.github.com/zen` in
the machine, through the dev relay, exit 0 with GitHub's answer.
**The deployed relay takes a GitHub sign-in** (`wss://rrd-tunnel.githubpage.workers.dev/`,
named in tunnel.json for the site): Origin is a browser's rule, and with it
alone the Worker was a port-443 proxy for any client that sent the site's.
Every address is held to `PER_IP` and every account to `PER_USER` (Workers
rate limits, 60 a minute, wrangler.toml); the page's first message is
`{type: "auth", token}` (`tunnelSignin()` in `app/tex.js`, a github.com
sign-in only, renewed first), which the Worker asks GitHub's `/user` about
and keeps by its SHA-256 (`signins()`: ten minutes, a refusal one); only then
is a name looked up or a connection opened, the ClientHello waiting for it.
Refusals after the upgrade travel as `{type: "error"}`, which the page logs.
The dev relay ignores the sign-in. **The Worker asks for its binary messages as
ArrayBuffers** (`server.binaryType`): under its 2026 compatibility date they
came as Blobs, the socket's writer refused them, and every connection died at
the ClientHello -- the tests' fakes never sent a Blob, so only the deployed
relay showed it. Measured from Node against the deployed relay: TLS 1.3 to
api.github.com through it, GitHub's certificate verified, `/zen` in about a
second with the sign-in.
**The terminal panel is a shell** (`src/ui/screen.js`, `src/ui/shell.js`,
the shell section of `app/tex.js`): the line box sent each command down the
page's console with no input (`</dev/null`), so vi, less, top, a y/n
question or Ctrl+C at a prompt could not work, and a program left reading
the console would have held every compile behind it. The shell has a serial
port of its own, the machine's second (`ttyS1`, v86's `uart1`), with a
login shell on it inside the TeX chroot at /project, started by one console
command (`shellSpawn()`) in a loop that starts another when one exits. Keys
go to it as a terminal sends them (`keyToBytes()`, application cursor keys
when a program asks; a modifier inside the sequence, xterm's way, so
Ctrl+Left is `ESC [ 1 ; 5 D`, which busybox's line editor reads as a word
left -- Ctrl with anything but a letter sent nothing, and Ctrl+Backspace
and Ctrl+Delete are the line editor's word deletions at the prompt, ESC DEL
and ESC d, and xterm's on the second screen; busybox drops a sequence it
does not know, so none types junk; AltGr, which Windows reports as
Ctrl+Alt, types its character, and so does a Mac's Option when it
composes one (`macOption`, `composed()` in `src/ui/keyboard.js`: a
British `#`, a German `@ [ ] { } |`), where ESC and the character was
nano's M-# and left vim's insert mode -- Option with a key it leaves as it
is stays meta, and Option+arrows move by words; Shift+PageUp/PageDown scroll the view;
Ctrl+W, Ctrl+T and Ctrl+N never reach a page), and the port runs `-ixon`, so
Ctrl+S no longer stops the output until a Ctrl+Q; its output is drawn on a grid that knows cursor
addressing, scrolling regions, the second screen and the questions programs
ask it (where the cursor is: busybox asks after every prompt). Measured on
the guest, each one the hard way: started with `&` from a subshell, the
shell inherited SIGINT ignored and Ctrl+C reached nothing, so `setsid` runs
in the foreground (its job's group leader, it forks and returns); a serial
port's size lives only while someone holds it open, so `stty rows cols`
runs inside the loop once it has the port, and a resize is `stty` from the
console plus SIGWINCH to the shell's session (`pkill -WINCH -s`); and the
guest has no hostname, so the loop names it `machine` for the prompt. A
sync holds the shell's programs still while it reads the disk (`pkill
-STOP -s`, `-CONT` at the capture: they write without the guest's lock),
**but not a shell at its idle prompt** (`holdCommand()` in
`src/guest/shellhold.js`): idle is no command sent since the page last
drew the empty prompt (`shell.submitted`) and no process past the loop and
the shell (a job left with `&`). The count alone took a `while` loop of
builtins around a `sleep` for idle between sleeps, and the smoke test's
loop found /proc and /dev gone. Stopped whole, the shell echoed
nothing typed until the capture ended. At an idle prompt the page holds
back Enter and Ctrl+D (`InputGate`, the bytes before them sent) and sends
them after the remount; everything else is typed, echoed and edited as
ever. The File menu's commands go through the same gate (`typeIntoShell()`):
sent to the port directly, one chosen during a hold ran at once with /proc
and /dev down. The release rides the remount's own command (`prepare()`'s
`after`), and the next hold waits for the last resume to end
(`ShellHold`): the console runs commands in order, and a sync right behind
one with nothing to upload stopped the session before the old release ran,
which then let it go mid-read and opened the new hold's gate. The prompt
test reads the screen's model (`Screen.lastText()`), which the view now
fills as bytes arrive and draws at the next frame: the drawn grid trailed
the bytes, waited for a hidden tab to be shown, and had no line breaks
while the Console was shown; and a command counts as over only at an empty
prompt in output that came after its Enter. Stopping the programs alone and not the shell would not do: an
interactive ash waits for its job with WUNTRACED and would take the
terminal back from it, "Stopped". And after an Enter, once the shell has been quiet 1.5 s, the project is
scanned for what it changed, as after a line-box command. The line box is
kept as the Console (the switch at the start of the input row, this
browser's `tex.terminal`), and taken by itself for a machine restored from
a state saved without the port: v86 restores a port by reading its record
in the state and fails on one the state lacks, so the page asks for `uart1`
only on a cold boot or when image.json's `state.uart1` says the state has
it (`boot-state.mjs` now saves with it, and checks the restore finds it).
The pane's height less the grid's whole rows is a blank
spacer below the grid (`.sh-spare`): left to the top, it showed the last
pixels of the line before the screen, which after `clear` was old output
over the prompt. The panel's Clear clears the Shell when it is shown
(`Screen.clear()`: the scrollback goes, the cursor's line to the top,
nothing sent; on the second screen only the scrollback), and the chosen of
Shell and Console is drawn as chosen. **Its colours follow the page's theme** (`PALETTES` in `src/ui/shell.js`,
as CSS variables under the pages' own theme rules): a light scheme is not
the dark one inverted, since programs print "white" and "yellow" expecting a
dark ground, so those are dark grey and dark amber there, and every
background a light tint; each colour is checked on its ground, and the
text on each background, in `src/test-ui-screen.mjs` and by the contrast
audit in the page. **The page puts commands of its own on the shell's
PATH** (`installShellTools()`): `latex-rain` (`src/guest/latex-rain.sh`, LaTeX
commands falling to be typed), written once a boot into the tmpfs over the
chroot's /run, the preamble formats' (memory only, which a sync leaves
mounted), and reached through `ENV`, which the interactive shell reads
after Alpine's profile has set PATH afresh. Inside a function ash's `$1`
is the function's, so the script keeps its words in numbered variables;
it plays from 8 rows (the editor's panel gives about 9), its fall timed by
the height. `beep` (`src/guest/beep.sh`): v86's kernel has no PC speaker
driver (`pcspkr`'s input driver is not built in; checked in the bzImage's
strings), so a beep's KIOCSOUND reaches nothing and `beep -f 750 -l 300`
was silent, whatever v86's speaker (off, `disable_speaker`). The page's
beep sends each tone as the page's OSC (`beep <hz> <ms>`) and waits its
length; the page plays a square wave (`Speaker` in `src/ui/beep.js`, one
tone at a time, 20 Hz-20 kHz, at most 10 s: any program may send it),
also in a hidden tab, since the view reads its bytes as they arrive. `-n`
starts the next tone from the defaults, as beep(1) and busybox's applet do,
and a number's leading zeros are dropped (the shell's arithmetic read 0300
as octal). Off a terminal (the Console) it says where beeps play. And `alpine-repos` (`src/guest/alpine-repos.sh`): the image
configures no apk repository (`/etc/apk/repositories` is a comment: it
installs from the disk's files), so any package it lacks was "no such
package"; the command writes Alpine's main and community for the disk's
release, runs `apk update`, and with the internet off says where to turn it
on (`--off` writes the comment back). The mirror sends no CORS, so only
https:// reaches it, through the relay with TLS end to end. Measured on the
machine through the dev relay: `apk update` 45-86 s, one or two relay
connections a command; `apk add python3` (nine packages) 447 s, and Python
ran; `apk add nano` seconds. **Nearly all of an install is the download**
(`smoke-projects --apk-timing`, three runs, Python 3.14's 22 packages,
18.7 MB): the lists 48-88 s, the download 594-616 s, the install from the
downloaded files 18 s. python3's own package, 8.7 MB, took 254 s through
the relay and 0.59 s fetched by the same computer, and apk used 19 s of CPU
across a 615 s download: the machine waits, at about 34 KB/s. That was
v86's own TCP: `pump()` in libv86.js sends one 1460-byte segment and
nothing more until the guest acknowledges it, and Linux acknowledges a
lone segment when its delayed-ACK timer fires, about 40 ms. **Each
https connection now keeps six segments in flight** (`widenWindow()` in
`src/net/window.js`, from `acceptTunnel()`; the connection's own
properties patched, vendor/ untouched): every segment still goes through
v86's pump, its sequence number and send buffer moved to that segment.
Six because the ne2k drops a frame its receive ring cannot hold (eight
full frames under Linux's driver), and fewer when the guest's window is
smaller; v86 never retransmits, so a burst unacknowledged for 200 ms is
sent again from the last acknowledged byte. Measured the same way, two
runs: the lists 7 s, python3's package 5 s (0.54-0.60 s on the
computer), the download 14-16 s, the install 12-13 s. In the
measurement's runs, before the change too, apk fetch sometimes failed its
last five packages with "No such file or directory", most likely
because its steps run detached: a poll's Console command counted their writes as its own and
synced at once (`syncLargeWrite()`), and the sync took the chroot's /proc
and /dev down under them. The Shell had a smaller form of it: its
programs, stopped through a sync, were let go before the mounts went
back up, so `resumeShell()` now sends the remount ahead of the CONT. What apk installs is on the disk, so a
machine sync uploads it to the branch, **started as soon as the install
ends** (`installed()`, `planner.now()`): it waited for two idle minutes,
and an install is tens of megabytes, a minute or more of upload at the
governor's rate (measured, src/analysis/sync-speed.mjs: 42 MB 65 s), so a
tab closed meanwhile lost it. The Shell's apk tells the page with an OSC of
the page's own, `ESC ] 7701 ; installed BEL` after an add, del, upgrade or
fix that worked, written only to a terminal (`PAGE_OSC` in
`src/ui/screen.js`, drawn as nothing; any program may send it, and all it
does is start a sync early); the Console, not a terminal, is read from the
command line instead (`APK_CHANGE`). **It says when one starts too**
(`installing`, before the repositories' setup, and `install-ended` for one
that failed, from an EXIT trap that Ctrl+C reaches through an INT trap):
until the end the status bar says "installing…", leaving asks
(`installRunning()`), and the planner holds its idle sync (`hold()` in
`src/tex/syncplan.js`). The Shell's output was never activity, so two
quiet minutes into an install of minutes the idle sync paused apk, uploaded
the half it found, and the sync at the end uploaded the chunks rewritten
since again. Hiding the tab still syncs, as Sync does. A Shell back at an
empty prompt ends any install apk did not end itself (killed outright);
`shellAtPrompt({ empty: true })` is that test, since the trimmed grid's
last line is the command's own while it has printed nothing, and a quiet
`dd` had read as finished at its first pause. While the sync uploads, the status
bar counts it (`onUpload` on `Machine.sync()` and each host's
`commit()`: a blob at a time on GitHub, a batch at a time on the others,
no request of its own; shown from 8 pieces, with the time left at the
upload's own pace once it has run ten seconds -- it assumed GitHub's 150
pieces a minute, minutes off where a request is a batch), and until it
lands the sync state says so and leaving asks (`installOwed()`). Its
commit says what it carries, `autosave: installed packages` or
`autosave: terminal changes`, where every one was `autosave`;
`MACHINE_MESSAGE` takes both for the machine lane's. A sync that fails or
cannot start is tried again after the idle stretch, as any owed sync.
**So does any terminal command that wrote outside the project**
(`terminalWrote()` in `app/tex.js`): the page marked the machine owed only
for what it made or scanned (a save, a compile, a file under /project), so
`pip install`, `tlmgr install`, an install that failed half way or a file
in the home folder left the status bar at "synced", hiding the tab synced
nothing (the planner's `hidden()` runs only an owed sync), leaving did not
ask, and closing the tab lost it. The disk device counts every guest write
and keeps the ranges no sync has captured (`pending()`); after a Console
command, and at each quiet moment of a Shell command until its prompt is
back (watched past the minute an Enter used to buy), the page runs the
guest's `sync` and reads them. Writes not yet captured owe the machine
lane (`planner.machineChanged()`: no project commit, and a running timer
is not pushed back); past 64 KB for the command (`TERMINAL_OWED_BYTES`:
ash writes its history after every line, and "Leave site?" after an `ls`
would be ignored) the status bar says "disk not synced" and leaving asks
(`terminalOwed()`) until a sync captured after it lands; past 8 MB it syncs
at once, as an install does (`syncLargeWrite()`). Once the terminal has
run anything, the counter is also read every 5 s (`noticeDiskWrites()`),
for a program left running in the background. **The Shell's `apk` is the page's**
(`src/guest/apk.sh`, first on the PATH, `/sbin/apk` behind it): the
first command that needs package lists (add, update, search, ...) with no
repository configured runs alpine-repos itself, then the command, so
`apk add python3` just works; a package given as a file, `del` and
`info` go straight through. The applet is the first word past apk's own
options (an option's value with it: `-X <url>`, `--root <dir>`, `-t
<name>`): read from `$1`, `apk -U add` and `apk --no-cache add` set up no
repository and told the page nothing. **The Console has the page's
commands too** (its command runs with `SHELL_BIN` first on the PATH, the
tools written by its first command of a boot): it ran `/sbin/apk`, so an
`apk add` there, and File > Install on a machine without the Shell's
port, was "no such package". **editor.html's File menu types commands into
the Shell** (`runInShell()`, "rrd-shell-run"): Install a Linux command…
(a dialog of package names, `apk add` typed) and Play LaTeX rain. It starts
the machine when it is off, waits for the prompt, and refuses to type into
a program that is running (vi, an install), saying so; a machine without
the Shell's port runs an install in the Console. **Install TeX on this
machine is hidden while disabled**: every image carries TeX, so it was a
greyed item that explained nothing; it shows on a machine without TeX,
the one case where it runs.
On guest/init's own addresses (`LINK`), so the guest
needs no DHCP; the chroot's resolver line is written before the first
terminal command of a boot, switch on or off (off, a name that resolves
reaches the gate and is told why). A restore keeps the saved machine's
MAC address (`preserve_mac_from_state_image`): v86 gave the card a new
one while the guest's driver kept sending from the saved one, and the
card dropped every answer (measured: a cold boot fetched, a restore
could not ping the router). The gate is read per request, so the switch
needs no restart, and off it refuses in the tab. **Off, a site asked for
offers the switch** in a bar above the terminal's input (`offerInternet()`):
"The machine tried to reach <site>", with Turn on the internet and Not now
(no more asks that session). An `https://` site is named from the
ClientHello, which the tunnel now reads before closing an off connection
(`acceptTunnel()`; still no relay, socket or sign-in). The risk on is
real and accepted: a shared project's script runs in the machine of
whoever opens it, and could send the project anywhere over https; the
README says to turn it off for projects one does not trust.
It fetches `http://` as `https://` (the request ends in the page, so the
browser makes the secure connection), refuses this computer from a
deployed page (a shared project's script must not reach the services of
whoever opened it; a page on this computer, development and the smoke
test, may, by its own host name: v86 maps `http://<port>.external` to
localhost) and private networks always, also after a redirect, and says
each refusal to the guest as an HTTP answer its wget prints. What it
reaches is what CORS lets a page read: GitHub's API and raw files, not
package mirrors, CTAN or github.com's git; a browser extension fetching
for the page is the planned way past that. **A new
project opens without its machine too** (`createProjectBranch()`): with
GitHub or the tab's engine, its branch is made by one project commit of
its first files (the projects page's seed, or the starter) and nothing
else, and the session is built from that commit rather than read back. The
machine is made on that branch when something needs one: `peekManifest()`
takes a branch of `project/` files alone (and still refuses any other
branch without a manifest), `Machine.load({ projectOnly })` starts a fresh
machine on it, the boot pulls the files onto the new disk, and the
machine's first commit follows the branch's head carrying them (see the
`_branchCarry()` rule above). editor.html starts a browser that has not
chosen an engine on the tab's (the classic page stays on the machine's), so
no project boots until something asks for the machine. Its opening screen's
Open (the Boot button), pressed by a person (`event.isTrusted`; the page's
own clicks boot), connects if the form has not and opens the project the
same way (`openWithoutMachine()`, shared with `openFromUrl()`): it booted
the machine whatever the engine. **A project remembers
the engine, compiler and main document it was last compiled with** (`keepSettings()`): in
the projects record, written when a compile runs with anything else, and in
the page's URL (`engine=`, `compiler=`, `main=`), which the projects page writes from
the record, as it does the title. `openFromUrl()` takes them ahead of the
browser's choice and before it decides whether the machine boots, so a
project compiled on GitHub opens on any device without its machine; the
browser's choice is the default for a project with none. A project's
compiler is the same on every engine that runs it (`showCompiler()`):
with each engine's own memory, GitHub ran XeLaTeX where the tab ran
pdfLaTeX for one project. A copy takes its original's.
**editor.html has a Code/Visual switch** (the toolbar's first control,
this browser's `editor.visual`): Visual draws the open `.tex` file as a
document while it is edited as source (`app/visual.js`, reading spans from
`src/tex/visual.js`): headings set large, `\textbf`/`\textit`/`\emph` and
their kin styled, an `\item` its bullet, number or label, `\cite`, `\ref`
and `\label` chips, and `\includegraphics` the figure (tex.js answers
"rrd-figure" with an object URL: the image's bytes, or a PDF's first page
drawn by pdf.js, read as Download reads the file; null for EPS). Each
span's markup is hidden while no cursor or selection touches it and shown
the moment one does, so it is edited as typed. Math, comments and the list
environments' lines stay source, styled apart. The text is never changed:
Visual decorates the same document, so undo, search, Review's anchors,
saves and the branch see what Code shows. A view plugin may not hide a line
break, so markup over two lines is styled, not hidden. The editor page's
extensions are kept per sender (`source` on "rrd-editor-extensions":
Review's, Format document's keys, Visual's); one list for all let the last
sender replace the rest. And a sender hands its list over again on
"rrd-editor-ready", which tex.js says once its editor exists: tex.js can
still be loading when the shell runs, and a list sent then reached no one
(Visual drew nothing; Review only worked by handing over again on
"rrd-session"). Overleaf's Visual Editor parses with a Lezer
grammar and is AGPL; this reader is ours, one pass, no dependency.
**The writing tools** (`app/tools.js`) reach the project's files through
"rrd-project": tex.js answers with `read(accept)`, `known(accept)` (what the
page holds already, nothing asked of the guest) and `update(paths, change)`,
which reads, changes and writes in one hold of the guest, journals the
writes and marks them dirty as an upload is. The open file is never in an
`update`: it is changed through the view, so its undo has the change. *Find
in the project* keeps the texts before and after a Replace all, and its undo
puts back only a file that is still as the replace left it. *Citation from a
DOI* asks doi.org for `application/x-bibtex` (CORS checked for Crossref and
DataCite, no preflight), rewrites the entry (a key of author, year and first
word, `month` as BibTeX defines it, no link that repeats the DOI), and cites
an entry the bibliography already has rather than add it again. **The math
preview** is the browser's own MathML (`src/tex/mathml.js`): no KaTeX, no
fonts. Its markup goes in as HTML and is built from escaped text alone,
which `src/test-tex-mathml.mjs` checks along with every prefix of its
formulas (a lone `\` being typed threw, once); a command it does not know is
drawn as its name in the warning colour, never dropped.
**editor.html keeps every opened file as a tab** (editor-shell.js; each
file's undo, cursor and scroll were already kept, `Buffers` in
`src/tex/editing.js`), remembered per project in this browser. The shell
asks tex.js to open a file by path (`rrd-open`: a file in a collapsed
folder has no tree row to click) and hears the file list (`rrd-files`,
from `renderTree()`), so a deleted file's tab closes; neither needs
markup, so tex.html is unchanged. **The rail is the way to the file tree
and the bottom panel**: collapsed, each takes no room in editor.html (the
tree's column is 0 by an `!important` rule over tex.js's inline
`--sidebar-w`, the tree kept a hidden grid item; the folded panel is not
displayed), where tex.html keeps both strips for their toggles. **The
tree and the outline fold as VS Code's sections do** (`applyFolds()` in
editor-shell.js, this browser's `editor.sidebarFolds`): a chevron on each
header folds it to the header, the other takes the height, and with both
open a grip between them sets the outline's height (a double click gives
it back). The rail's collapse of the whole sidebar is apart from it. **Below
820px one pane fills the window**, the file tree, the editor or the PDF,
chosen from a bar along the bottom (`#paneBar`, `setPane()` in
editor-shell.js, kept on `main` as `data-pane`, which wider windows
ignore): a file chosen in the tree opens in the editor, the Files pane
opens a collapsed tree, the Layout menu's choice is the pane shown, and
the PDF tab carries the error count and a dot for a PDF not yet looked at
(the rail's badge has no room there). The menus and the toolbars scroll
sideways rather than go missing or wrap; it used to show the editor or
the PDF with no way to the tree, and the File menu alone. smoke-projects
drives it at 390 x 844 with real taps. **A status
bar runs along the bottom of editor.html** (`#statusbar`, VS Code's
shape): the branch (always, from the URL: the top bar's line under the
title leaves it out when it reads as the title, and the bar copied that
line once; a click opens its `project/` folder on the host's site in a
new tab, `branchPage()` in `src/host/adapter.js`, each host's address its
own, given once tex.js says the host on "rrd-session": the branch's top
level is mostly the machine lane's chunk objects), sync (a click syncs), the machine, the last compile's
error and warning counts (a click opens the log view), the message, the
cursor's line and column (a click is Go to line), the open file's save
state, where and how Compile builds (engine, compiler, main document; a
click opens the compile options), the last compile's state and its passes
(each in the tooltip). **The passes say how many times TeX ran and why
that many** (`passSummary()` in `src/tex/compile.js`, on `#passes` as
`data-summary` and `data-why`): every engine runs TeX until another run
would print the same, so a recompile is usually one, and "1 pass" with
nothing said read as a setting of one pass. The machine's chain says why
it stopped (`stopped` on its result: `settled`, `unresolved`, `error`,
`ceiling`); the tab's compile counts its engine runs and those BusyTeX
left out as repeats, and GitHub's its latexmk's (`latexmkRuns()` in
`src/tex/actions.js`, the compiled document's part of `latexmk.txt`).
Those two were one row named "pass 1" whatever they ran. No setting
chooses the number: a fixed count wastes passes or stops with ?? and a
stale table of contents, and Clean is the way to compile from scratch. The message, sync, save, compile states and the
passes are tex.js's own elements (`#status`, `#syncstate`, `#savestate`,
`#compilestate`, `#passes`, hidden and summed up), moved into the bar
with their ids; the rest the shell draws, the compile setup told by its
menus themselves (`watchMenu()`: each value setter wrapped, the options
watched), since tex.js sets them without a change event; it was read once
a second. **The top bar says who can read the repository** (`#repoVis`,
under the title): Private, Internal (every signed-in user of the host),
or Public in the warning colour, since a public repository shows every
project, its PDFs and its comments. It costs no request: each host's
`validate()` reads it from the repository answer it already fetches
(`visibility`), and tex.js sets `data-repo-visibility` on the root
element for the shell. **The main document follows the open
tab** when that tab is a document of its own (a root `.tex` that
`isDocument()`): a chapter, `.bib` or `.sty` keeps the last one, which
is what a chapter compiles through; the Compile menu's "Main document
follows the open tab" turns it off. The PDF pane follows the main
document (`showMainPdf()`): that document's last compile this session
(`state.pdfs`, its result, so Download, Publish, SyncTeX and the
diagnostics follow), else the disk's PDF of it, else a notice that
there is none yet. On GitHub a build carries only the last document's
state (`state/` on `<branch>-pdf`), so alternating two documents costs
each build its carried files. The page
says whether the machine runs (`setMachineState()`: `data-machine` on the
root element, off / starting / on): editor.html's rail draws it as a dot,
the terminal offers **Start the machine** while it is off, the boot log
says no boot has run, and chktex is greyed with why; the opening screen
shows plain steps ("Reading the project's files", "Starting the machine")
mapped from the console's lines, which stay in the Console and Boot log.
`tools/smoke-projects.mjs` drives both: the glance's lines before the
boot's, the build's PDF before the machine is up, and a branch session that
edits, syncs, compiles on GitHub and then starts the machine from the
terminal, whose disk has the edit.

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

**The record must describe the disk, not the branch.** A project commit is
built on the branch's project files as they stand (a web edit or a
web-added file is kept), but the index it returns is this session's view --
the caller's index plus its own writes and removals -- because that index is
what the page records on the disk. Recording the branch's tree claimed files
the disk never received, and the next boot's pull kept the disk's older copy
of a web edit and took a web-added file for one deleted on the disk; the
next project commit reverted the one and deleted the other
(`src/test-tex-project.mjs` replays that boot). For the same reason a save
that failed to reach the disk (`PendingSaves` in `src/tex/editing.js`) stays
pending after the project lane pushes it: every sync first writes pending
saves (`writePendingSaves()`), and while one still fails the record names
the disk's own id for that path (`diskIndex()` in `src/tex/project.js`), so
the next boot pulls the pushed edit instead of pushing the disk's older text
back. Dropping it at the push left the editor reopening the old text.

Saving: compile writes into `/project` in the guest. The two lanes sync at
different speeds (`src/tex/syncplan.js`): an edit commits the project lane
after 15 s; the machine lane follows after 2 minutes idle, when the tab is
hidden, or on Sync/Switch -- a full sync runs machine then project. A
project-only commit needs the branch to exist (`machine.head`; otherwise it
would be born without a manifest) and the lease vouched for by the keeper
(it does not read the lease itself); failing either, it is a full sync. `isBuildOutput()` in `src/tex/project.js` filters LaTeX build
artifacts by suffix (compound extensions like `.synctex.gz`, `.run.xml`
included). `pdfa.xmpi` is deliberately **not** filtered: it is generated once
but is user-editable metadata and belongs in the history. A path no git tree
can hold -- an empty, `.`, `..` or `.git` component, any case -- never goes
down the project lane (`isTreePath()` in `src/tex/project.js`; the scan's
`guestChanges()` skips it, `readProjectChanges()` leaves it out and the page
names the folder once a session, and `commit()` refuses one by name before
any request). A resume repository cloned into `/project` with its `.git/`
did this: the branch's first project commit sends the whole workspace,
GitHub answered `422 tree.path contains a malformed path component` on every
retry, and branches 49-51 of a real repository never got a `project/`. Such
files stay on the disk, which the machine lane carries. `doSync` runs one at
a time (`state.syncQueue`): the debounced autosave and the Sync button would
otherwise overlap two syncs on one branch. Note the order in `doSync` is
machine-then-project despite the sentence above -- both are in the same call.
**A sync holds the guest only while it reads it**: the project files
(`readProjectChanges()`), the base record, the unmount, the flush and the
dirty chunks; `Machine.sync({ onCaptured })` says when the device was read
for the last time, and the page lets the guest go there. The uploads, the
commits, the ref updates and the conflict replays need no guest (they work
from what was read; `src/test-engine.mjs` checks the replay reads nothing).
Holding it through them kept a compile clicked during a sync at "waiting for
the machine…" until the commit landed -- 64.5 s against 3.6 s in the smoke
test with the ref update held 30 s. What changes the disk after the capture
is the next sync's: `planner.captured()` marks the capture and
`synced(mark)` keeps it owed.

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
otherwise taken for current and kept its wrong numbers. A compile whose
labels did not move does not rewrite its xref file but **touches** it
(`touch -c`, no blob changes): left at its old time after an edit to the
document's prose, the file stayed older than its source, and every compile
of its reader compiled the document again first and reported the build
failed. Do not make passes change to chase `\Sref` warnings: they
are not rerun-fixable, only data-fixable.

**GitHub's runner and the tab make the xref files too**, for their own
compile only. Neither keeps xref files between compiles nor has file
times to judge one by, so the page asks `plan()` in `src/tex/xref.js`
(the same `resolve()`) which documents the compiled one reads labels
from (`xrefPlanFor()` in `app/tex.js`, from the project's root `.tex`
files), and each engine compiles those first, one level deep as the
chain: the workflow's `xref` input (sent only when there is a plan: a
workflow older than the input refuses a dispatch naming it) runs latexmk
on each before the main document, in every attempt, and the workflow's
own copy of `labelsFromAux()`/`xrefFile()` makes the file from its .aux
(`src/test-tex-actions.mjs` runs that copy against the module, byte for
byte); BusyTeX's `compile({ xref })` compiles each and hands its labels as
the xref file, over the project's copy, and compiles it again only when
its sources changed (`projectSignature()`, the compiled document's own
`.tex` left out). Neither writes the file to the branch or the disk.
Measured: on GitHub, `texs/rrd`'s main text took 44 labels from the
supplement and the supplement 28 from the main text, no `??` left in
either; in the tab, the supplement compiled for its labels in 4.5 s.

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
The registration (`registerMapFiles()`) spells each path once, in a shell
loop, and splits the paths over as many commands as the console's 900-byte
line needs: it was one line spelling each path three times, and the Inria
poster's fontawesome7 and MnSymbol made it 1013 bytes. The runner refused it
after tlmgr had installed both, so the packages were on the disk with their
maps unregistered, and no later compile repaired that -- the tlpdb held them,
so nothing was installed again. A machine that hit it before the fix keeps
those two maps unregistered until an `updmap-sys`.

Two stages find what to install (`src/tex/compile.js`). Before the first pass,
the imports and font families of the whole project -- every `.tex`, `.sty` and
`.cls` at any depth, scanned by one guest grep (`importLines()` in
`src/tex/files.js`), plus the main document read whole -- are planned and
installed, minus any package or class the project ships itself (a résumé's own
`altacv.cls` is not replaced by TeX Live's). After each pass, a `File ... not
found` in the log is installed and the pass rerun, up to 3 rounds; that catches
what packages pull in transitively. Scanning only the main document used to
leave an `\input` chapter's import to the log loop, one failed pass per
package, since nonstop TeX stops at the first missing file. A font family
(`\setmainfont{Inria Sans}`, or one a XeTeX log names) is matched against the
owner map's font file stems with and without its spaces (`fontOwners()` in
`src/tex/packages.js`): the files are `InriaSans-*.otf` and `FiraMono-*.otf`,
and matched with the spaces neither of the poster's families was installed.
A biblatex style is its files, planned like an import: `style=x` is
`x.bbx` and `x.cbx`, `bibstyle=`/`citestyle=` one each, from
`\usepackage[...]{biblatex}` or `\ExecuteBibliographyOptions`
(`texBiblatexStyles()`; the `files` of `planInstall()`, quiet for a style
the image has), and biblatex's own `Style 'x' not found` is those files
missing in the log. The upstream Inria poster's `style=apa` stopped there
with `biblatex-apa` in the mirror. (It then needs biber: the image has none,
but both compile lanes run BusyTeX's WASM copy in the page for a .bcf --
`src/tex/biber.js`.) The WASM lanes' `texNeeds()` asks the same.
A babel language is its `.ldf` the same way (`texBabelLanguages()`): each
option of `\usepackage[...]{babel}` that can be a language name, a `main=`,
and the class's options in a source that loads babel; babel's keys, a
class's paper/size/layout options and hyphenated modifiers (`es-tabla`) are
left out. In the log, babel 26 (TeX Live 2026's `errbabel.def`) no longer
names the file -- `Unknown option 'spanish'.` and then `Suggested actions:`
-- so an option followed by "If supported and it's a language" is recorded
as `spanish.ldf` missing; the older "language definition file x.ldf was not
found" is still read. Reading only the old wording, the ETSII thesis
template (`texs/Plantilla_LaTeX_TFT_ETSII`) stopped on its first BusyTeX
pass with nothing named to fetch; now `babel-spanish` is unpacked from the
mirror before it (38 pages, no errors).
XeTeX's last log line has no byte count (`Output written on x.pdf (1 page).`
-- xdvipdfmx writes the PDF), and the parser used to require one, so no
machine XeLaTeX compile had a page count.

**Nothing already installed is installed again.** `installFromTl()` asks the
local tlpdb (`/usr/share/tlpkg/texlive.tlpdb`, `installedTl()`) first and runs
tlmgr and `mktexlsr` only for what is missing; `added` lists only those. The
owner map keeps naming a package after it lands, so before this every compile
of a document importing fontawesome5 spent 63 s on tlmgr being told "package
already present" (first install 96 s); measured after: 0.1 s, and a whole
second compile 4.3 s.

The engine menu (machine/WASM/GitHub, `#engineKind`) picks where a compile
runs. **GitHub is GitHub's runner** (`src/tex/actions.js`), offered only
when the host is GitHub (tex.js adds the option, so neither page's markup
names it): a native 64-bit TeX Live 2026 from the official texlive/texlive
image, pinned by digest (`IMAGE`, `latest@sha256:...` of 2026-11-22: `latest`
is rebuilt weekly and becomes TeX Live 2027 on its release, while the
machine and the tab are 2026; a new pin is a new cache key, so each
repository copies the tree again once), kept in the repository's Actions cache, running latexmk with
pdfLaTeX, XeLaTeX or LuaLaTeX, biber and Python included, no network. The
workflow (`tools/actions/tex-compile.yml`) must be on the repository's
default branch; the first GitHub compile asks before writing it there
(`ensureWorkflow()`), and a sign-in without the right to write workflows
is told what it needs. **It was `rrd-compile.yml` until 2026-12**: a
repository that has the old file is offered the move, one commit on its
default branch through the git data API (its own tree as the base, the
new file added and the old one deleted; `_move()` in
`src/tex/actions.js`), where the contents API would make two commits and
leave one with both workflows or neither. Declined, builds dispatch the
old file (`keepLegacy()`), and `findRun()` takes either run title,
`tex compile <build>` or `rrd compile <build>`. The TeX Live cache keys
keep their `rrd-texlive-` names: renamed, every repository would copy the
whole tree into its cache again. A job that fails, or no PDF in 25 minutes, falls
back to the machine, as a BusyTeX crash does. The page follows the run's
`compile` job, not the run: a second job may still be rebuilding the
repository's TeX Live (below) when the PDF is out. **It reads the outputs
as soon as that job's Publish step has succeeded**, polling every 2 s
(`pollMs`), and reads them in three round trips (`outputs()`: the
`-pdf` branch's top folder in one contents-API listing, the build record,
then the four files together). Measured on github.com, a CV whose compile
takes 1-2 s: the page noticed a finished job 4-6 s late at 4 s a poll,
and read its outputs in eight requests in a row, 4.2 s; now 0-2 s and
1.9 s, and the build 24.6-26.0 s → 19.0-22.3 s from the dispatch. The
rest is GitHub's: the dispatch (1.6 s), a runner (3.5-4 s) and the job
(11-16 s). **The page also watches `<branch>-pdf` itself**, the branch the
Publish step pushes: each poll lists its head (`headsWithPrefix()`, a 304
the rate limit does not count while it has not moved), and a head it has
not seen is read by its commit id, so a lagging read of the name cannot
answer the build before. GitHub's Actions API reported two builds of one
document about a minute after their runners had published (one job marked
complete 35 s after its last step; the PDFs on the page 55-60 s after the
push, a third 7 s), and the jobs of those runs answered 502 and 504 when
read again. **A 5xx or no answer while following a build is asked again**
at the next poll (`passing()`), up to 15 polls in a row; a 4xx is an
answer at once. One such answer had failed the whole compile.
**A compile with nothing changed builds nothing**
(`lastBuildIfCurrent()` in `src/tex/actions.js`): the last build on
`<branch>-pdf` is the answer when it compiled the same main document,
compiler, pinned image and label documents (`xref`), made a PDF, and
compiled the project's files as they are -- the head, or a
commit with the same project folder id (`sameProjectFiles()` in
`src/tex/project.js`: a machine sync moves the head, not the project).
Eight requests, about a second, where a dispatch was a whole build (28 s
on the sandbox, 2-3 s of it TeX); Clean always builds. A build that
ended with errors (latexmk not 0) answers too when its record says it ran
with the same Stop on first error (`halt` in `build.json`), which decides
whether errors leave a PDF: the same files give the same errors, and
latexmk handed that build's state does nothing (1.1 s on the runner, 76 s
from the dispatch to the same PDF, for a document whose every build ended
in an error). A record without `halt`, from an older workflow, is built
again. The preview's
"last GitHub build's PDF" is current by the same test, not by the commit
alone. **A build that falls back says why and where its time went**:
`build.json` names what the repository's copy lacked (`lacked`) and times
the fallback apart (`ms.first`, the compile on the copy; `ms.whole`, the
whole tree's restore; `ms.compile`, the compile on it), and the page's log
names each missing file once. It had counted the restore as the compile:
"the compile 93.6 s" for a thesis that wanted `appendix.sty`, 80 s of it
restoring the whole tree. **The whole tree is also kept as one squashfs
image** (`IMAGE_KEY`, `-sqfs-v5`), mounted read-only at `~/texlive`
(`whole_tree()`), and a build that needs the whole tree restores it
before the archive (`FULL_KEY`), which it falls back on, unpacked as ever.
Only the rebuild job makes the image, from the archive, after the PDF is
out (`Make the whole of TeX Live an image`): a build never packs one, so
nothing on the way to a PDF waits for it (made inside a build, once, it
had added 63 s to that build). Measured on four runners, each restoring
both and compiling the same two documents, in both orders: the image's
restore, mount and compiles took 29.6-51.2 s where the archive's took
40.8-68.9 s, 11-18 s less on every runner (the restore 22-37 s against
38-66 s; the mount and font cache 3-12 s against under 1 s; the compiles
no slower). Builds on the repository's copy restore neither.

Two things make a build fast, both the workflow's. **The repository's own
TeX Live**: a build on the whole tree (4.9 GB, 2.2 GB in the cache, 35-80 s
to restore) is traced with strace, and a second job copies out what the
traced builds opened -- each package's whole folder, each font family's
folders in every form -- into a copy of its own (183 MB in the cache for
the five `texs/` samples, 2-4.5 s to restore). A build on that copy whose
log says something was not found that the whole tree found compiles again
on the whole tree, traced, and the copy grows; it is asked after a compile
that worked too, since a substituted font or a skipped optional file still
makes a PDF. **A package the main document loads by name that the copy
lacks** sends the build to the whole tree before any compile
(`preflight_packages()`, one `kpsewhich` for all of them), where the
compile would stop at it first (1.7-4.1 s on inria's beamerposter). Left
out of it: a package the project ships anywhere in its folder, one a
`filecontents` environment writes, and one `known.txt` says no TeX Live
has; each would send every build of its project to the whole tree for
nothing. **`project/` is fetched in the background while TeX Live is
restored** (the fetch actions/checkout made: the branch alone, depth 1, no
blobs but `project/`'s; the token in the fetch's environment, never in a
URL or `work/.git`), and waited for just before TeX Live is mounted;
`build.json` keeps the fetch's time and the wait's (`ms.fetch`,
`ms.waited`). Measured on the sandbox, six builds each way: the checkout
had been 1.3-3.8 s on the path; the fetch took 0.8-1.1 s beside the
restore and the build waited 20-109 ms for it, and the job less the
restore went from 3.7-6.6 s (4.9 s on average) to 2.6-3.4 s, one build at
6.7 s (3.6 s on average). The restore alone moves 9.8-16.3 s from build to
build, so a single build's total shows none of it. **What the copy lacks is fetched alone** (`packages.js` in the
workflow, `fetch_lacked()`): the copy carries an index of the whole tree
(`rrd/packages.tsv`: each package's revision, its files and a digest of
them), so the packages the preflight or a compile's log names come from
CTAN's containers, or from texlive.info's archive of the image's day when
CTAN has moved on, and are used only when their files are the whole tree's
byte for byte. The whole tree is still the answer for a program, a format,
the hyphenation, more than 40 packages or 80 MB, and the log says which.
What a package's own source loads is fetched as a guess, at most 12 packages
and 8 MB: followed without a bound, four packages missing became
thirty-three, one after another, past the limit after 51 s. Never from
`tex/latex-dev/`, LaTeX's next release under the same file names. Measured
on the sandbox: four missing packages (siunitx, cleveref, raleway, forest)
31.5 s from click to PDF, where the whole tree took 121 s, and 18.4 s for
the build after. **The copy is kept in a draft release too**
(`rrd-texlive`), since GitHub drops a cache nobody used for a week: with
every cache deleted, a build took it from there, 21.7 s to the PDF. **The
first build makes room before it pulls the image**: GitHub's runner ran out
of disk ("No space left on device"), so preinstalled SDKs no build uses go
first, on GitHub's own runners only.
**It is kept under a limit**
(`OWN_LIMIT_MB`, 1 GiB): each unit (a package's folder, a font family, a
lone file) carries the day a trace last reached it (`rrd/used.tsv`), and
past the limit the units unused longest go first, never one this
rebuild's traces reached (a link's target included: `pdftex`, `xetex` and
`latexmk.pl` went once, reached only through links) nor `bin/` and
`texmf-dist/web2c/`. A build that needs a unit that went falls back to the
whole tree, and its trace brings the unit back. Unbounded, the sandbox's
copy reached 1.47 GB in the cache after its 36 samples, about as slow to
restore as the whole tree. **A font scan is not a use**: one XeLaTeX build
of a thesis opened all 15,937 font files of the tree (each twice in a row),
the limit could drop none of what a trace reached, and a real repository's
copy was 2.86 GB, 45 s to restore for a CV whose compile took 2 s. A
process that opens fonts of 64 or more families is scanning (no other
process of that repository's traces passed 12), and of the font types
fontconfig reads, a file counts as opened by it only when the same process
opened it again apart from the scan, or another process opened it
(xdvipdfmx embedding it); a unit the day's traces reached only by a scan
leaves the copy even under the limit. Past the limit, units last used the
same day go largest first. The copy records the limit it was pruned under
(`rrd/limit`), and a build that restores a copy without it starts the
rebuild once, traced or not, so a copy made before the rule shrinks by
itself. Run on that repository's twelve traces, the rule kept 21 font
families where the old one kept 423. A dispatch the repository's workflow refuses
for an input it does not declare (older than the page, the update
declined) says so and makes the next compile ask again (`outdated` on
`BuildError`). **What the last compile
wrote** (`.aux`, `.bbl`, `.fdb_latexmk`, ...) is kept under `state/` on
`<branch>-pdf` and put back beside the sources for the next build of the
same document and compiler, never over a file the branch holds; a compile
that fails on one of those files runs once more without them -- but not
for a font or file missing (`not loadable`, `cannot be found`, `not
found`), which no carried file causes wherever TeX reports it: a thesis
asking for Tahoma and Georgia met them first in its `.toc`, and every
build after an edit compiled twice (37 s and 24 s where 19 s was the
whole compile; `compile_carried`, run through a shell by the suite). Clean
(`clean`) carries neither. Measured on a private sandbox
(`tools/actions-spike.mjs --rounds 3`, five samples): the first round on
the whole tree 55-104 s from the click to the PDF, every later round on
the copy 15-25 s (ETSII 22-23 s; 4-6 minutes a pass on the machine), the
same PDFs, the Inria poster's fonts and size identical to the container's.

Rules from the spike, each measured: the tree must run where the image put
it (bind-mounted at `/usr/local/texlive/2026`) with the image's own
`09-texlive-fonts.conf` and a system font cache built for it, or XeTeX
picks other faces of the same family (Fira Mono Oblique for upright, the
Inria poster); the runner's disk holds the image or the tree, not both,
when the cache is written; the whole tree is cached before anything
compiles, and TeX runs as `nobody`, so no document's shell escape reaches
what later builds restore; and the rebuild job reads every kept build's
trace (artifacts `rrd-trace`, a day), not its own run's: GitHub keeps one
job waiting in a concurrency queue and cancels the one it replaces, and
builds finishing together left their files out of the copy (fqdoa fell
back to the whole tree twice). A private repository pays for all of it in
Actions minutes; the first build in a repository, which fills the cache, is
about four minutes.

The rest of this section is the machine and WASM.
**WASM is BusyTeX** (`src/tex/busytex.js`), its driver picked by the compiler
menu: pdfLaTeX runs its pdfTeX (`pdftex_bibtex8`), XeLaTeX its XeTeX
(`xetex_bibtex8_dvipdfmx`), LuaLaTeX its LuaHBTeX (`luahbtex_bibtex8`).
**LuaLaTeX was GitHub's and the machine's alone until 2026-12**, though the
release always had the engine: the pack the page loads carries
`luahblatex.fmt` and luaotfload's font name database, built with the pack
(neither is in `texlive-extra.txt`, which lists 7 of the pack's 23,883
files short, none a file a compile looks up). Measured in headless Chrome:
a plain document 1.7-2.0 s, a `fontspec` family by name (TeX Gyre Termes)
2.1-2.8 s and 2.9 s as a new session's first compile, so no session scans
the fonts; two engine runs a compile, `busytex-runs.js` leaving the third
out; 4.2 s click to PDF in `smoke-tex --busytex`. A family from the project
or the machine gets the same `.fontspec` file as under XeLaTeX. XeLaTeX ran on Tectonic until a side-by-side measurement in one headless Chrome:
Tectonic was 10-20 times faster on small documents (0.15-0.6 s against
2.7-3 s) and a 41 MB download, but its `\XeTeXglyphname` traps the engine
(Known gaps), so fontawesome7 and the Inria poster crashed it, where
BusyTeX's XeTeX compiled both (the poster in 22.6 s); and BusyTeX is TeX Live
2026, the machine's release, where Tectonic's bundle, addons and packs were
releases of their own. The Tectonic lane (`src/tex/wasm.js`, its suite and
`vendor/tex-wasm/`, 41 MB) was routed by nothing after that and was removed
on 2026-11-28; git history keeps it, and this file's notes on it. Under XeLaTeX,
BusyTeX's fontconfig finds a family its packs carry by name (TeX Gyre Termes,
Latin Modern); a family whose files come from the project or the machine it
does not see, and that family gets a `<Family>.fontspec` naming them
(`families()` in `compile()`; `fonts()` in the page's
`machineTree()` for the files, looked up as `xelatex`), also when only the
log names it. A failure of the engine itself -- the worker crashing,
throwing or silent for ten minutes -- is marked (`engineCrashed`), and the
page compiles the document with the machine's own compiler instead
(`prepareMachine()`, `machineCompile()` in `runCompile()`), saying so.
BusyTeX's engine, worker and TL2026 data packs live beside the TeX image in
`spikes/tex/image/busytex/` (gitignored, 636 MB; `node spikes/tex/busytex.mjs`
builds them). The page loads only `texlive-extra` (341 MB): the release's
three packs are tiers, and every path in `texlive-basic` and
`texlive-recommended` is also in extra (`PACKS` in `src/tex/busytex.js`; the
suite checks it against the unpacked release). The packs' own loaders cache
them in IndexedDB (`EM_PRELOAD_CACHE`), and **every other file of the
assets folder goes through Cache Storage** (`src/tex/busytex-cache.js`,
wired in `busytex-worker.js` and `biber-worker.js`): the cache is named by
SOURCE.txt's pinned SHA-256, so a new build replaces it; `importScripts()`
gets blob URLs fetched through it ahead. It used to be the HTTP cache's,
and on a disk with 1.1 GB free Chrome kept none of busytex.wasm's 31 MB:
every session downloaded it. The body is read whole before `Cache.put()`:
given the network's response or a clone, Chrome refused the wasm with
"encountered a network error" every time (measured in a worker). After a
load the page asks for persistent storage, removes stale `EM_PRELOAD_CACHE`
entries (packs no longer loaded, chunks past a pack's count, chunks a
refused write left with no metadata; `planPrune()`), and logs where BusyTeX
came from (`describeLoad()`); the editor's settings show the storage and
clear it. Measured, two headless sessions in one profile: the second asked
the server for SOURCE.txt alone and was ready in 1.3 s. Only the first
session downloads, as long as the browser keeps the site's storage;
the page starts that load in the background after boot when the tab's
choice is WASM pdfLaTeX (`preloadBusytex()`). Those packs omit collection-publishers, collection-science and
Lato from collection-fontsextra. **What a document needs from those comes from
the machine's own TeX tree**, which is the same TeX Live 2026 release: before
the compile, every package, class, `\bibliographystyle` and `\bibliography`
the project's sources ask for (`texNeeds()`), and what those files ask for in
turn, that neither the packs nor the project carries -- the packs' contents
are the release's own file list beside them (`texlive-extra.txt`, read once a
session) -- is looked up with one `kpsewhich` inside the chroot and read out
in one `tar` (`treeFiles()` in `src/tex/files.js`), one guest command a
round; after it, any file the log still names as missing, and the compile
again (at most three times). A file of a **font package** the machine has
installed -- a TeX Live package with map files (`repo.json`'s `maps`) --
brings the whole package (`fontPackageFiles()` over the owner map): its
`.fd` files, metrics, fonts, encodings and `.map`, which no source names and
whose absence LaTeX only warns about while it sets another font. A file the
machine does **not** have, from a TeX Live package its index names
(`planInstall()`), comes with its whole package from the mirror's container,
**unpacked in memory and never installed** (`containerFiles()` in
`src/tex/files.js`): the container -- the disk's cached copy, or fetched
from the app's origin -- is unpacked by the chroot's `xz` into the tmpfs
over its `/run` (the preamble formats' tmpfs; the script refuses to run
without it), read back as one archive and removed. Installing was tried
first and measured: Lato through the machine's installer wrote 470 chunks,
and the next sync uploaded **117.5 MB** to the branch, for a compile that
needed the files and not the install. Both paths are `machineTree()` in the
page. Everything a session took is kept and handed to every later compile,
so a recompile asks the machine for nothing; a new session unpacks again. A
package may load a TikZ library no source names: `quantikz.sty` asks for
`quantikz2`, whose code file is neither in the packs nor named by the
document. `texNeeds()` reads `\usetikzlibrary` from the sources and from
every fetched `.sty`, and asks for `tikzlibrary<lib>.code.tex`,
`pgflibrary<lib>.code.tex` and `tikzlibrary<lib>.tex`; `arrows.meta` is the
second form. TikZ's `I did not find the tikz library 'x'` is the log's
fallback. The package itself still arrives by its `\usepackage` name; only
the library it names comes with it. `quantikz` is absent from the mirror's
`repo.json`/`owner.map`, so a machine without it cannot have it installed;
it must already be on the disk. A load inside `\IfFileExists`, or in a
macro's body, is not followed (altacv's simpleicons, IEEEtran's
comsoc-only newtxmath); the log catches what that misses. This replaced two
lists kept in the repository:
copies of single files in `spikes/tex/busytex-extra/` (IEEEtran.cls,
algorithm2e.sty), where every paper beyond the list stopped at its first
`\usepackage` the list lacked -- `texs/rrd` at `algorithm`, then
`algpseudocode`, then `IEEEtran.bst` -- and an `extra/texmf.tar.gz` of Lato
and Font Awesome 5 from tracked TL2024 APKs, pinned "to match the machine"
long after the machine moved to TL2026. The resume's first BusyTeX compile
of a session now waits for Lato's container (11.8 MB, 48 MB unpacked, 1,835
files) to be unpacked on the machine; Font Awesome 5 the packs carry, in
their own TL2026 version. The flattened files reach pdfTeX the way the
tar's did, map included; that is verified for Lato only. A project's own
copy of a name wins. The machine still holds
the project; both WASM lanes read and write files through the same 9p share
helpers as the VM chain, so the viewer, lanes and history do not know which
engine ran.
No shell-escape under WASM. BusyTeX ships the biber assets, and both compile
lanes use them through the page's own worker (`src/tex/biber.js`,
`src/tex/biber-worker.js`); BusyTeX's built-in biber is never sent a job. When
a machine pass writes a .bcf and the guest biber exits 127, the page takes the
.bcf and the project's .bibs, runs the runner, writes the .bbl back, and the
next machine pass typesets a real bibliography. BusyTeX's pdfLaTeX lane does
the same from the .bcf its first pass writes: the upstream worker exposes only
a whole-project read, so `src/tex/busytex-worker.js` wraps it and adds one
file read; the page's runner returns the .bbl, and a second compile with both
bibtex and biber off typesets it. The `.bcf` is the fact, not a source string:
the default backend and one a class or style sets are invisible to a scan.
The `.bcf` is also excluded from the files handed to BusyTeX, so a previous
compile cannot select biber for a run that failed before writing a new one.
Measured in `tools/smoke-tex.mjs --biber` (a first compile that also installed
logreq and etoolbox): pass 1 147-190 s, the browser's biber 3.8-4.2 s, pass 2
26-29 s, no undefined citation, 67 checks passed. With `--busytex --biber`,
the same document compiles through BusyTeX pdfLaTeX after its machine copy is
removed: the browser's biber runs from the new .bcf, the bibliography
resolves, and the run passes 83 checks. A classic `\bibliography` with a
non-ASCII key needs one more step under BusyTeX pdfLaTeX: pdfTeX writes the
key's bytes into the .aux as `^^c3^^bc`, and `bibtex8 --8bit` takes that form
literally, so the key is undefined. The wrapper decodes those high bytes in
the .aux just before BibTeX runs (`decodeCaretEscapes()` in
`src/tex/bibtex8.js`); XeTeX writes raw UTF-8 and needs nothing. The
machine chain does the same for an .aux its bibliography scan finds an
escape in (`caret:` from `BIB_AUXES`), and reads no .aux to find out: read
before every bibtex run, a compile with citations paid a round trip an
.aux, nearly always to find nothing. The .bcf's escapes are decoded the same
way before biber (`src/tex/biber.js`), and that alone was not enough: **the
WASM build's XML::LibXML hands back every string as undecoded UTF-8 bytes**
(utf8 flag off; the native module returns characters), and biber reads the
.bcf through it and the .bib through btparse, which decodes, so a key
outside ASCII never matched its own entry -- `\missing{}` in the .bbl, the
citation undefined, in both lanes. A character reference (`&#252;`) comes
back as bytes too. The worker writes a Perl module into biber's filesystem
and loads it with `-M` (`UTF8_FIX` in `src/tex/biber-worker.js`): it wraps
`XML::LibXML::Simple::XMLin` and decodes each byte string of its answer that
is valid UTF-8; decoded strings and ASCII pass through. Found on a user's
IEEE paper citing `sünkel2025...`; reproduced in Node on the real biber
(`src/test-tex-biber.mjs`, which fails without the module). The smoke
test's own sünkel key had the same bug and passed anyway, because the log
parser did not see the warning: biblatex quotes a key `'so'` where the
kernel writes `` `so' `` (and names one outside the body with no page), and
`classifyWarning()` in `src/tex/log.js` matched the backtick alone, so
**no undefined citation of a biblatex document was ever counted** -- not by
the panel, the status line, or the chain's `settled()`. Both quotes are read
now; a line of exactly 79 columns is TeX's cut, joined to the next with
nothing between (the key had read `...optimizatio n`); and a name's `^^xx`
bytes are shown decoded. The same
documents carry Unicode prose and .bib fields through the machine and
BusyTeX's pdfLaTeX and XeLaTeX; the checks are that they compile with no
errors and the citation resolves, not that text extraction preserves every
glyph -- OT1's ToUnicode map still drops `ł` from copied text although the
page shows it. The WASM lane compiles the other document of an \Sref/\Mref
project first, for its labels (above). `tools/smoke-tex.mjs --busytex` compiles through BusyTeX's XeTeX and
pdfTeX and the machine; `--resume` adds the `texs/resume`
document and compiles it through the machine and BusyTeX's pdfTeX and XeTeX,
which need Lato and Font Awesome 5.

**Programs run through shell escape.** The machine compiles with TeX Live's
default restricted shell escape (no `-shell-escape`), whose allowed list
includes a few package programs (minted's `latexminted`). TeX logs each call
as `runsystem(<command>)...<status>` -- `executed`, `executed safely
(allowed)`, `disabled (restricted)`, `disabled` -- and `parse()` in
`src/tex/log.js` reads them into `log.shell`, joined across the 79-column
wrap. `executed` is all the log knows: a program the shell could not find
shows only on the console (`sh: latexminted: not found`, `system returned
with code 32512`). So after a compile that **failed**, and only for the
programs it ran, the chain asks the machine (`shellPrograms()` in
`src/tex/files.js`, one script through the share, inside the chroot): the
command each name finds; when none, a TeX Live script by that name under
`TEXMFDIST/scripts` (installFromTl() skips the `.ARCH` packages that carry
the `bin/` links); and the interpreter either's `#!` line names, and whether
the machine has it. `shellEscapeNotes()` turns that into one console note a
program. Nothing names a package: the page used to match minted's own error
text and assert that the machine has no Python 3.

The page's other notes on a failed compile go by what the run reports, not
by a package's wording. **A DVI that did not become a PDF** says why from the
converter's exit code (`convert` in the result carries `engine`, `code` and
the converter's last words): 127 is "the machine has no dvipdfmx", anything
else dvipdfmx's own failure, which used to be called "not installed" too.
**A package that needs XeTeX or LuaTeX** under pdfTeX is any package error
naming those engines, on its first line or the `(name)` lines it goes on in
(`engineMismatch()`; `more` on a parsed error) -- fontspec, unicode-math --
named from its own error; the page knew fontspec's wording alone and
recommended mathptmx by name. **A cascade is one row** in the diagnostics
panel (`collapseRepeats()`): neighbouring entries at one place whose messages
differ only in a closing parenthetical merge with a count -- one family that
never loaded under a `\url` made some three hundred `\textfont 0 is
undefined (character h)` errors of the upstream poster's log, each a row.
**Errors in `-file-line-error` form are errors** (`./main.tex:12: ...`, how
GitHub's runner compiles): `parse()` reads such a line as the `!` form it
stands for, with TeX's own file and line. Read only in the `!` form, no
error of any GitHub build was ever parsed -- the panel said "No problems
reported." under every failed build -- and no missing file was named.
**LuaTeX's errors in a document's Lua are errors too**: `[\directlua]:1:
module 'x' not found:` has no `!` line, and the panel showed only the
fatal line after it; it is read as `! LuaTeX error ...` with its `l.<n>`,
and a missing module is its `x.lua`, fetched as any missing file (`LUA_ERROR`
in `src/tex/log.js`; an error inside a `.lua` file is the file:line form).
**Each error carries a hint** (`hintFor()` in `src/tex/hints.js`), shown
under it in the panel and in the gutter's tooltip: the package a command or
an environment needs (the command is the one TeX stopped at, `command` on
the parsed error), with the `\usepackage` line and Add to preamble, which puts it in the
main document as an undoable edit (`preambleLine()`: after the last package
that always loads, before hyperref and cleveref, never inside an `\if`); a pdfTeX primitive
under XeLaTeX or LuaLaTeX (the AAAI template's `\pdfinfo`); a Microsoft
font TeX Live does not carry and the family that takes its place,
metric-compatible where one exists (Georgia is Gelasio; `font` on the
parsed error, joined across the wrap); and TeX's common messages in plain
words. **An argument never closed is placed at its brace**: TeX can only
say where the file ended ("File ended while scanning use of ..."), so the
error sat on the document's last line, and a compile benchmark's
`\foreach ... {%` left open eighteen lines above `\end{document}` was
nowhere to be seen. The page reads that file (the editor's text, a save or
the page's copy, else the disk, `diagnosticSources()`), and
`unclosedBrace()` in `src/tex/hints.js` finds the first `{` no `}` closes,
past comments, escaped braces, `\verb` and verbatim environments; the
entry, its jump and the gutter go to that line, and the hint quotes it.
No `texs/` source but the benchmark has one. **And pdfTeX's "no output PDF
file produced" says why**: pdfTeX and LuaTeX remove the PDF at a fatal
error, pages before it included, where XeTeX's `.xdv` keeps them -- the
benchmark gave XeLaTeX ten pages in TeXlyre's demo and in the tab, and
pdfLaTeX none in either. BusyTeX still answers such a compile with an
empty PDF, which the page showed as pdf.js's "The PDF file is empty" over
the errors; empty is no PDF now (`compile()` in `src/tex/busytex.js`).
The idea is Overleaf's; its rules are AGPL-3.0 and this app MIT, so
none of them were copied. **The list is one function** (`listDiagnostics()`
in `src/tex/editing.js`): errors with their hints, warnings, and **info**
-- overfull and underfull boxes, apart as Overleaf has them, so a thesis's
dozens of boxes do not bury the one undefined reference -- repeats
collapsed. tex.html shows it as the strip under the editor; **editor.html
shows it as a log view in the PDF pane** (editor-shell.js): a button beside
Compile whose badge is the error count (the warning count when there are
none) swaps the PDF for All / Errors / Warnings / Info tabs and one card an
entry (the message, its file and line, a jump to it, the hint with Copy),
and back. **A card opens to the lines TeX wrote for it** (`excerpt` on each
parsed error and warning, from the log's own lines, file:line form and
all, at most 20): an error from its message through its `l.<n>` line and
TeX's help up to the blank line after it (LaTeX's own errors have blank
lines before `l.<n>`), a warning with the lines its message joined plus
`(name)`-shaped continuations it did not (LaTeX's `(Font)  using ...`),
a box with the box's own lines. tex.js publishes the list as an `rrd-diagnostics` event, with
whether the compile left a PDF and whether it is a compile's own answer
(`fresh`), and answers the jump's `rrd-goto` (`gotoDiagnostic()`, the
strip's own click); the view opens by itself for a compile that failed with
no PDF and closes when a later one writes one. The strip is hidden in
editor.html, not removed: tex.js fills it on both pages, and the rail's
error badge counts it. **Suggest fix** (`src/tex/fixer.js`, editor.html
only): an error's card asks a language model the user chose in the
settings (`#aiDialog`), from the page, with the user's own key -- this app
runs no model and no server for it, and nothing passes through us. Three
ways to call one: Chrome's built-in model (the Prompt API, Gemini Nano: no
key, nothing leaves the computer), Anthropic (with its
`anthropic-dangerous-direct-browser-access` header), and OpenAI's chat
format, which every other provider offered speaks (OpenAI, Gemini's
OpenAI-compatible endpoint, OpenRouter, Groq, Mistral, DeepSeek, Together,
or the user's own address: Ollama, LM Studio). Measured with CORS
preflights (2026-12-01): all of those answer a browser's call; OpenCode Zen
answers no preflight, so it is not offered; GitHub Models, which our
GitHub sign-in would have reached for free, was retired 2026-07-30. What is
sent: the error, its log excerpt, the page's hint, the file's lines within
20 of the error (numbered), its preamble when it has one, and the
project's file names, at most 200, no contents (`buildPrompt()`) --
Overleaf's Error Assist sends the error, the relevant lines and the file
names, by its documentation; its prompt is not public. The first ask for
a provider says so and waits. The answer is an explanation and edits
naming each line's current text, shown as a diff; Apply opens the file and
applies, in one undoable transaction, only the edits whose line was sent
and still reads as the model says (`planEdits()`). **Suggest a different
fix** asks again with the suggestions already shown (`previous`), and the
model is asked for another. The provider and model are kept in this browser
(`rrd.fix`), the key in this tab (`rrd.fix.key` in sessionStorage) unless
the user asks to remember it -- never in a URL, a branch or a commit, and
sent only to the chosen provider; signing out removes it from both. Any script on the site can read the
browser's storage (the asset host's scripts run there), which the dialog
says. `src/test-tex-fixer.mjs` checks the requests with a fake fetch and a
fake Chrome model; smoke-projects drives the card with a stand-in Chrome
model. **Stop on first error** (`#haltOnError`, in both
pages; this browser's `tex.haltOnError`, off by default) stops every engine
at the first error, with no PDF: the machine's passes run with
`-halt-on-error` (`haltOnError` in `compile()`, the nested compile too),
GitHub's latexmk with `-halt-on-error` and without `-f` (the workflow's
`halt` input, sent only when on: an older workflow refuses it, and the
error says so), and BusyTeX's runs get it from the run hook (`halt` on
`shapeRuns()`'s handle, set by the worker from the request's
`halt_on_error`), which adds the flag to XeTeX's runs and, off, takes the
pipeline's own `--halt-on-error` off pdfTeX's and LuaHBTeX's: with it, one
error lost the tab's pdfLaTeX and LuaLaTeX PDF where XeLaTeX, the machine
and GitHub kept theirs. Off, the hook also takes a run whose log says it
wrote pages for one that worked (`wrotePages()`): the pipeline ends a
compile at a run whose terminal output names an error, and LuaHBTeX runs
in nonstopmode on every pass, so an undefined command lost a two-page PDF
that its log said was written. A run that wrote nothing still fails.
An emergency stop still leaves pdfTeX and LuaTeX with no PDF (both drop
the PDF at a fatal error, here a file that ends inside an argument), where XeTeX's .xdv keeps the
pages shipped before it; the compile benchmark's unclosed `\foreach` gave
ten pages under XeLaTeX and none under the other two in the tab: the
runaway argument swallowed its last three pages, which TeXlyre's demo
reported as a successful XeLaTeX compile of ten. Closed, pdfLaTeX and
LuaLaTeX give all 13 pages in the tab (71 s and 74 s), and XeLaTeX stops
at the stress figures with `TeX capacity exceeded, sorry [main memory
size=5000000]`: the pack's XeTeX has the memory its format was made with. Measured on GitHub, a copy of the uis thesis template with its
missing fonts: the compile 16 s off, 3 s on (35 s and 22 s from the
dispatch).

BusyTeX's pdfLaTeX is pdfTeX, as the machine's is (Tectonic's XeTeX-core
microtype broke a rare line differently and shifted fqdoa's last pages): on fqdoa it
matches the machine page for page (13/13 identical extracted text, identical
line counts and column bounds, sampled glyph positions 0.00 pt apart; the PDF
is 730,242 B against the machine's 734,518 B).

**A save made while the guest is busy is journaled at once** (`whenSaveable()`):
the autosave waits for the guest behind a compile pass, and the journal
entry used to wait with it, so a tab that crashed during a pass lost what
was typed since it began.

**A file opens while the guest is busy.** Every read goes through the
console one command at a time, and a compile pass is one command: a file
clicked in the tree during a compile opened only when the pass ended
(11.8 s in the smoke test with the guest held 12 s; 11 ms now). The page
keeps the bytes it last read or wrote of each file (`FileCopies` in
`src/tex/editing.js`; seeded by boot's pull, which reads them anyway, and
by the project lane's reads), tied to the scan that vouched for them: a
scan that shows the file changed or gone drops the copy, and one written
since the last scan takes the next scan's signature. While `guestLock` is
held, `openFile()` shows the copy at once and reads the disk again behind
the holder (`checkOpened()`), following it when the editor has no edits of
its own; the file being left is saved behind the holder too
(`leaveFile()`), its copy taking the text at once. Without a copy the
editor says it is waiting for the machine, and the latest click wins.

**A file opened is overtaken by the next one, at any await.** Drawing a PDF
figure's preview takes a moment, and `state.previewing` was set when it
ended: a text file opened meanwhile was marked a preview, which `saveNow()`
never writes, and what was typed into it was lost without a word. The mark is
now set as the preview starts, and `showPreview()` answers whether it is still
the one shown (`previewSeq`). `branchOpen()` also dropped what was typed while
the next file's read was out; it saves again after the read, as `openFile()`
did. **An edit the page makes goes through `applyEdit()`**
(`src/tex/editing.js`): read-only stops the keyboard, not a dispatch, and the
change filter of a stopping machine drops the change silently, so Accept in
Review marked a suggestion accepted with the text unchanged. **The projects
page checks its host after every wait** (`refresh()`): a slow listing of one
repository replaced the list of the one opened since, whose rows' actions go
to the open repository. `tools/smoke-ui.mjs` drives each of these; run it
after any change to `app/`.

**What the page offers around the editor, and the rules they keep.** Clean
(compile from scratch) removes the main document's build outputs
(`cleanable()` in `src/tex/project.js`) and keeps its PDF, another root
document's outputs, and a `.bbl` in a project with no `.bib`: a
submission's hand-made bibliography (arXiv asks for one) is a build output
by name, so on no branch, and removing it would lose it. It keeps the
preamble format too: one that breaks a pass is dropped by the pass, and
the first version of Clean that dropped it cost every pass from scratch
its preamble (the ETSII template's first pass, on a user's machine: 335 s
with it, 377 s without). From scratch is about three passes where a
recompile is one, so after a last pass over 30 s Clean asks first. Download .zip
(`src/tex/zip.js`) carries what `project/` on the branch would: no build
outputs, no main PDF, no path a git tree cannot hold. Every upload -- the
file picker, the folder picker, files or folders dropped on the tree (on a
folder's row, inside it) -- goes through `uploadEntries()`, which writes
them as archives (`apply()`) and schedules the sync. A lone `.zip` is
offered unpacked where it lands (`unzip()` and `projectEntries()` in
`src/tex/zip.js`: the central directory, stored and deflated entries,
macOS's `__MACOSX/` and `._` files left out, one folder wrapping every
entry taken off -- Overleaf's export has the files at the root, a GitHub or
journal template one folder down); declined, it is uploaded as the file. The file
tree's own actions (a row's Download, Rename, Delete, a folder's New file;
`treeRow()`) work in a session without the machine as on it, through the
same `disk*()` calls, and Download already while the preview shows; they
were offered only once a machine was up, so every one was greyed out where
editor.html opens most projects. smoke-projects uses each there, and a
sync after them leaves the branch as the tree is. The Log tab is the
last compile's transcript (`logText` from the machine chain, BusyTeX's
whole record from the WASM lane). The sync indicator and the "Leave site?"
guard count what a writer would lose: unsaved text, failed saves, and paths
the project lane owes -- the machine lane's own changes sync when the tab
is hidden. The editor wraps long lines (on by default), matches brackets,
and folds environments and sections (`foldEnd()` in `src/tex/assist.js`);
Ctrl+B and Ctrl+I wrap the selection in `\textbf`/`\textit` or take the
wrapping off (`toggleWrap()`), bound ahead of the default keymap, whose
Mod-i selects a syntax node the legacy stex mode does not have; the Keys
button lists the editor's shortcuts. **Format document** (editor.html's
Format menu, Shift+Alt+F; `src/tex/format.js`, our own) indents the
selected lines, or the file, by their environments and brace groups at the
editor's indent unit: verbatim environments (verbatim, lstlisting, minted,
comment, ...) are left as they are, `document` adds no level, and only
lines whose indentation changes are edited, each its own change in one
transaction, so one undo takes it back. Its suite runs it over every
`texs/` source and checks it changes nothing but leading whitespace and is
the same run twice. The editor page's extensions are kept per sender
(`source` on "rrd-editor-extensions"): with one list for all, the
formatter's keys replaced Review's highlights. A sender hands its list
over again on "rrd-editor-ready", which tex.js says once its editor
exists: tex.js can still be loading when the shell runs, and the key sent
then reached no one. The PDF has a page box, and its links
work: pdf.js draws pages onto canvases, so each link annotation gets an
anchor over it (`addLinks()`), into the document or out of it to the web
or mail only. Its search runs as it is typed, a quarter second after
typing pauses (`SEARCH_TYPING_MS`), from two characters: one letter
matches most of a page; Enter and the arrows step through the matches,
at most 500 boxes drawn. A machine compile over a minute is offered the
tab's engine ("Compile in the tab", `offerTab()`), once a session, when
nothing in it needs the machine -- an engine BusyTeX has, no program run
through shell escape, BusyTeX's assets served: the
machine's pdfTeX runs on an emulated x86, and the ETSII thesis template
took 4-6 minutes a pass there against 45 s for the whole compile in the
tab, and 15 s for the next one (measured in `--etsii-machine`). Its ×
(`#tryWasmNo`, in both pages) declines it for that project in this
browser (`tex.tabOfferDeclined`, `rememberKey()`): it had no way to say
no and stayed in the PDF's toolbar until taken. Per project, since the
answer is usually the document's.

Dev loop: there is no HMR. After changing anything under `app/`, the user
reloads the page. A machine that is mid-session keeps its state on the branch,
not in the tab, but the tab holds the only device -- closing it before syncing
loses the dirty set by design (that is what Save is for).

**Except the editor's saves, which this browser keeps until a project commit
carries them** (`src/tex/journal.js`, IndexedDB `rrd-journal`, scoped by
endpoint, repository and branch). An edit is on the disk two seconds after
typing stops, and the disk is the emulator's memory: a crashed or killed tab
in the fifteen seconds before the project lane (or the two minutes before
the machine lane) took the edit with it, and "Leave site?" only covers a
deliberate close. `saveNow()` and `leaveFile()` record the bytes
(`journalRecord()`, only in a tab holding the lease), a delete or rename
drops or moves the entry, and a project commit that lands settles every
entry whose blob id its index names -- a save made while the commit was out
has other bytes and stays. At boot, after the pull and the first scan,
`offerJournal()` compares each entry with the disk (the pull's copies, else
one `readMany()`): one the disk holds is dropped, and the rest are
**offered** above the editor, never applied unasked -- the branch may have
moved since, and the choice is the user's. Restore writes them as one
archive and marks them dirty, so they sync like edits; Discard drops them;
a path saved in this session before the answer is left out of either. The
journal never stands for the branch's state and touches neither lane.
Entries over 30 days old are dropped. The smoke test's fifth boot crashes a
tab between a save and any sync and restores the edit.

**Signing out removes this browser's copies of private projects**
(`src/tex/signout.js`, the projects page's Sign out): the sign-in, the
Suggest fix key, and the journal, the chunk copies (`rrd-objects`), the
formats (`rrd-formats`), the tab's last compiles with their PDFs
(`rrd-results`) and the seeds (`rrd-seeds`), each database emptied
store by store -- `deleteDatabase` would wait for an open editor's
connections to close, and every open behind it with it -- and never made
when absent (the open's upgrade is aborted, so its owner still makes it
with its stores). It took the sign-in alone, and the next person at a
shared computer could read the rest from the browser's storage. The
journal is the one thing there that exists nowhere else, so its entries
are named and asked about first (`pendingEdits()`); Cancel keeps it all.
TeX Live's containers, BusyTeX's files and the pages' settings stay: public,
or no one's, and slow to fetch again. An editor tab left open keeps its
token in memory until it is closed.

## Booting the page in a browser

The suites never boot a machine, and two bugs reached a real tab because of it
(a setTimeout called off its window; a token header fetch refused). After a
change to `app/` or anything the page drives, run the smoke test:

```
node tools/smoke-ui.mjs             # the pages' races: no machine, no TeX image, about 20 s
node tools/smoke-tex.mjs            # in-memory GitHub (tools/fake-git-host.mjs)
node tools/smoke-tex.mjs --real     # github.com: GITHUB_TOKEN + RRD_REPO=owner/repo
node tools/smoke-tex.mjs --busytex  # the above, plus the WASM lane: BusyTeX XeLaTeX and pdfLaTeX
node tools/smoke-tex.mjs --resume   # the above, plus the Lato/Font Awesome resume
node tools/smoke-tex.mjs --rrd      # --busytex, plus texs/rrd's IEEE paper under BusyTeX
node tools/smoke-tex.mjs --install  # plus tlmgr installing fontawesome5 from the mirror
node tools/smoke-tex.mjs --inria    # --busytex, plus texs/inria's poster: BusyTeX XeLaTeX, then the machine
node tools/smoke-tex.mjs --shell    # plus a document running a program the machine lacks
node tools/smoke-tex.mjs --biber    # plus a biblatex document: the page's biber (with --busytex, its pdfLaTeX lane too)
node tools/smoke-tex.mjs --etsii    # --busytex, plus the Spanish ETSII template: babel-spanish from the mirror
node tools/smoke-tex.mjs --etsii-machine  # --etsii, plus the template from scratch on the machine (~20 min) and the tab's offer
node tools/smoke-projects.mjs           # projects.html + editor.html, in-memory GitHub (~4 min)
node tools/smoke-projects.mjs --real    # the same on github.com: GITHUB_TOKEN + RRD_REPO, a repository kept for tests
node tools/smoke-projects.mjs --busytex # plus BusyTeX loaded twice in one profile, the second from this browser's copy
SMOKE_ONLY=tab node tools/smoke-projects.mjs  # the tab's engine alone, without the machine (about a minute)
node tools/smoke-projects.mjs --remote-assets  # the large files from another origin, as a static deployment fetches them
node tools/smoke-projects.mjs --https          # plus the machine's https:// through the dev relay to api.github.com (needs the internet)
node tools/smoke-projects.mjs --apk-timing     # --https, plus apk add python3 timed in its parts from Alpine's mirror (about 20 minutes)
                                               # (every run types into the terminal's Shell: a command, a file reaching the tree, Ctrl+C, the port's size,
                                               #  its colours in both themes, the internet bar, a game of latex-rain, alpine-repos with the internet off,
                                               #  File > Install a Linux command and Play LaTeX rain)
node tools/stage-assets.mjs [--out dir]  # the asset host's tree (parts as .img.zst); lists it without --out
node tools/actions-spike.mjs [--source cache] [--rounds 3] [--only etsii,inria] [--clean]  # GitHub builds of texs/ samples on RRD_REPO, timed; later rounds edit and rebuild one branch (spends Actions minutes)
node tools/xz-corpus.mjs [--limit N]  # every mirror container through src/tex/xz.js against xz -d, byte for byte
```

`tools/smoke-projects.mjs` covers the pages around tex.js: sign-in (token,
and GitHub's own through a real `tools/bridge.mjs` and `tools/fake-github.mjs`
when port 9000 is free), the repository picker, the project list from one
branch listing, rename, tags, archive, trash, delete forever and copy (each
checked on the host: the record on `rrd-projects`, the branches), a new
project from a template and from a .zip opened in `editor.html` (booted,
compiled, the menus, toolbar, layouts, rail, terminal and build-file toggle
used, then synced by Home), a compile on GitHub's runner (the engine
offered for a GitHub host, the workflow installed after the page asks, the
edit on the branch before the build, the build on `<branch>-pdf` and not
listed; the in-memory host's runner makes a one-page PDF, `--real` compiles
on GitHub and spends the repository's minutes), and with `--busytex` the second session asking
the server for SOURCE.txt alone. Run it after any change to `app/` as well
as smoke-tex: editor.html carries every id tex.js looks up, and only a boot
of it shows one missing. `--real` names everything with the run's id,
deletes what it made (and `rrd-projects` when the repository had none) unless
`--keep`, and waits on its host checks, since GitHub's reads lag its writes.

**Signing in on a static host.** GitHub's device flow needs no secret, but
its two endpoints (`/login/device/code`, `/login/oauth/access_token`)
answer no CORS, so a page cannot call them. Locally the bridge relays them;
on the static site a Cloudflare Worker does (`tools/signin-worker/`,
`https://rrd-signin.githubpage.workers.dev`), and `signin.json` at the root
names it with the OAuth App's client id for the page's hostname
(`src/host/signin.js`; a committed file, never a URL parameter, as with
`assets.json`). The page runs `DeviceLogin` itself against it, asking for
`repo workflow`: the projects, and the GitHub engine's one write of its
workflow. The relay passes those two paths alone, the flow's fields alone,
the app's client id alone, and answers with CORS only the origins in
`ALLOWED_ORIGINS`; it keeps nothing (`src/test-signin.mjs`). The smoke test
signs in through the relay's own code on `localhost` in front of
`tools/fake-github.mjs`. `DeviceLogin` calls the browser's `fetch` through a
wrapper: kept as a property and called as a method, Chrome refused it
("Illegal invocation"), which Node does not. Changing the client id or the
site's origin means `wrangler deploy` from that folder after editing
`wrangler.toml`. **With `"web": true` in its `signin.json` entry the
site signs in with GitHub's web flow instead** (`webSignIn()`,
`finishWebSignIn()` in `app/projects.js`): the tab goes to GitHub's own
sign-in page with a random `state` and a PKCE challenge (S256), both kept in
its sessionStorage with "Keep me signed in" as ticked; GitHub sends it back
to the projects page with a code, which comes off the address before
anything reads it (the page's own query goes back on, the `?api=` seam
included: the projects page's development hook for the in-memory host,
taken only on a page served from this computer for an API on this
computer, `devEndpoint()` in `src/tex/projects.js` -- the page sends its
token wherever it points, so on the deployed site a crafted link handed a
visitor's token to whoever ran the API it named); and the relay exchanges the code, adding the OAuth App's client
secret, a Worker secret (`CLIENT_SECRET`, `wrangler secret put`), which
GitHub requires even with PKCE. The relay exchanges only with a verifier
and a `redirect_uri` on an allowed origin, and never carries one flow's
fields in the other's request. The OAuth App's callback URL must be the
projects page (GitHub allows one per OAuth App, so a local run keeps the
device flow through the bridge). The smoke test drives it against the fake
GitHub in `app/idp.js`, which requires the secret and the verifier, with
the smoke's projects page registered by `tools/fake-github.mjs --callback`.
**With `app` in the entry (`{clientId, slug}`), a link under Sign in with
GitHub signs in through the GitHub App** (`#githubAppSignIn`; `texbranch`,
client `Iv23liPp6U07wzZpQk6h`; Contents, Actions and Workflows write,
Metadata read; installed on chosen repositories). The button itself stays
the OAuth App (every repository), the user's choice of default.
Its user token expires after 8 hours, so the sign-in record keeps `app`,
`refresh`, `expiresAt` and `refreshExpiresAt` (`readAuth()`/`writeAuth()`
in `src/tex/projects.js`), and every host request renews it
(`renewToken()` in `src/host/adapter.js`): 5 minutes before it expires (at
most half a short token's life), and once on a 401, one renewal shared by
the requests that need it. The renewal itself (`src/host/session.js`) asks
the relay with `grant_type=refresh_token` through the client that signed
in (the relay adds that client's secret) under one Web Lock for the
site's tabs, reading the stored sign-in again first: a refresh token works
once, and another tab may have spent it. Both pages pass the renewal to
their hosts (`renewal()` in `app/projects.js`, `tokenRenewal()` in
`app/tex.js`, for the token the page opened with). **The lock alone did
not cover tabs that keep their own copy**: without "Keep me signed in" the
sign-in is in each tab's sessionStorage, and a project opened in a new tab
takes a copy. The first tab to renew spent the refresh token and kept the
new pair to itself; the other's next renewal was refused
(`bad_refresh_token`, on the live site, the projects page and an editor
open past 8 hours). So each page keeps a `signinPeers()` for its life (a
BroadcastChannel, `rrd-auth`): a renewal is announced and the other tabs
keep the newer pair of the same account in their own store, and a tab
whose refresh token is refused asks the others for theirs (400 ms) before
giving up -- the question carries no access token, and only a newer pair
of the same account answers it. **A page left during its renewal took the
new pair with it**: GitHub spends the refresh token when it reads the
request, the answer came to nobody, and the next page was signed out (the
smoke test used to wait for every renewal before leaving a page). So a
service worker makes the request (`src/host/renew-sw.js`, its logic in
`src/host/exchange.js`; scoped to `src/host/`, so it controls no page) and
keeps the answer under the refresh token that bought it until a page says
it has stored it: the next page asks with the spent token it finds and gets
that answer, GitHub asked once. A sign-in kept in the browser waits in
IndexedDB (`rrd-renewals`, emptied by signing out), a tab's own only in the
worker's memory, never on disk. Without service workers the page asks the
relay itself, as before. **Only GitHub's refusal ends a sign-in**: an answer
that carries no `error` of its own (the relay's 502 page) or a 429 said
nothing about the refresh token and signed the person out all the same; it
is a failed request now, tried again with the next.
**A sign-in that is over is said once, with
the way back**: the renewal's `signedOut` error (refused, past six months,
gone from the browser) makes tex.js say it in a bar above the editor
(`signedOutNow()`, "Sign in again"; both pages) and tell the editor page,
whose opening screen showed the token form with the dead token in it and
now shows the message and **Sign in again** ("rrd-signed-out"). That
removes the dead sign-in (`leaveForSignin()`, only while the stored one is
still the one this tab gave up on) and goes to
`projects.html?signin=again&return=<the editor's address>`, which keeps the
repository and the address in this tab (`rrd.signin.again`, an hour),
strips the parameters, and shows the sign-in card; the next sign-in on the
same host goes straight back to the project. **An editor opened with no
sign-in at all** (a project's link in a new tab or another browser: without
"Keep me signed in" the sign-in is the tab's) offers Sign in with GitHub
first where the site offers it (signin.json's relay, or the bridge), the
token form behind "Use an access token instead" (open from the start for a
browser that last came in with a token, `rrd.signinWith`): the same route
as `?signin=open`, whose card names the project (`title` from
`returnTarget()`) instead of saying a sign-in ended. It offered the token
form alone. Either route goes straight back only with a sign-in to the
editor's host, or the editor would send the page there again. The projects page removes
nothing on a link's word: with a sign-in in place it goes straight back.
Removing it there instead let a crafted link sign anyone out, and kept a
revoked sign-in whose token had not yet expired, which sent the page back
to the editor to fail again. The address is taken only when it is the
editor beside the page (`editorReturn()` in `src/tex/projects.js`), so a
crafted link cannot send a fresh sign-in elsewhere. The projects page's
own renewal that ends removes it and shows the card without the address
(`signinEnded()`), where the list failed request after request. Edits made
meanwhile are in the journal. **Which app signed in is
recorded, never guessed** (`appFields(answer, now, app)`): the OAuth App
has opted into expiring tokens, so its answer carries a refresh token too;
taken for the GitHub App's, its token was sent to `/user/installations`
(403, on the live site). An expiring OAuth sign-in is renewed through the
OAuth App's client, and lists `/user/repos`. The repository step
lists the app's installations' repositories (`installedRepositories()` in
`src/host/github.js`; `/user/repos` answers an app token with every
repository the user can reach, measured: 16 listed, the app installed on 1)
and links the app's install page.
The fake GitHub has a test app whose tokens expire after 40 s
(`Iv23.test-app-do-not-trust` in `app/idp.js`); the smoke test signs in
through it and sees the list's token renewed through the relay, then gives
the stored sign-in a spent refresh token and opens an editor: the card
offers Sign in again, the projects page says why, and GitHub's sign-in
lands back in the same project.

**Deploying on a static host.** GitHub Pages publishes the code (at most
1 GB, no file over 100 MB); the files under `spikes/tex/` (about 2.3 GB with
the mirror) go on an asset host with CORS, laid out by
`tools/stage-assets.mjs`, and `assets.json` at the root maps the page's
hostname to that base (`src/tex/assets.js`; a host not listed, localhost
included, keeps everything beside the app). Rules that keep it working:
the image's identity is `IMAGE.url` and never moves -- every branch's
manifest names it -- only where it is fetched from does; the parts are
`.img.zst` there, because v86 cuts a part's name at the leftmost
`/\.[^\.]+(\.zst)?$/` and a dotted host otherwise garbled every part name
(it then retries a 404 forever); a host without the raw image is fine, the
parts' record gives the disk's length, and with neither the boot says so
instead of hanging; a new image build gets a new base. The asset host runs
code in the app's origin (BusyTeX's scripts, the disk), so its base comes
from the committed file and never from the URL. `--remote-assets` serves
the staged tree from 127.0.0.1 to an app on localhost and checks the app's
own server is asked for nothing under spikes/tex/. **The mirror is asked
again on every fetch** (`mirrorFetch()` in `src/tex/asset-paths.js`,
`cache: "no-cache"`: an unchanged file is a 304 by its ETag), and the asset
host keeps its `owner.map` and `repo.json` as `Cache-Control: no-cache`. R2
sends no Cache-Control of its own, so a browser kept a file as long as it
chose (a tenth of its age): after the live mirror was replaced, a page went
on reading the index of eleven days before, which named no container for
`algorithm.sty`, and compiled without it for a day.

It serves the repo with Range support, boots the page in headless Chrome from
the local TeX image, edits, waits for the autosave lanes, compiles through the
machine, syncs and opens history, checking the branch after each
step; then it reloads the page and boots the same branch again, the only boot
that hydrates an existing machine, and checks that every chunk came from the
browser's copy, the project pull rewrote and kept nothing and read the disk's
record of the project files, and the edits survived; a file made behind the
editor before the reload is owed to the branch and sent, and nothing else is
-- not the `.git/config` made beside it, which the in-memory host refuses as
GitHub does.
After the first compile it sweeps the editor/PDF split a frame at a time
and counts `ResizeObserver loop` error events, which must be none: the PDF
pane's refit ran inside its own observer's callback and resized what it
observed (now in the next frame, with the pane's scrollbar gutter reserved).
Then it uses the tools around the editor: it checks that lines wrap and the
document environment folds, that the page box shows page 1, that clicking
the compile's status opens the whole log, and that the sync indicator says
something it can say; it catches Download .zip at the anchor's click and
reads the archive back (sources in, the build's outputs and main PDF out),
and drops a file on the tree with a synthetic `DragEvent`. Clean comes last
of all, after the fourth boot -- it removes the build's outputs, which the
steps before it rely on -- and must say it removed `main.aux` and compile
with the preamble format, which it keeps. The page asks before it is left
with unsynced work; Chrome shows that question only after a real user
gesture, which the driver never makes, but the driver answers one if it
comes rather than hang a navigation.
After the preamble format's checks it compiles twice with nothing changed
between, the digest threshold lowered for the starter: the second compile
must show the disk's PDF and run no pass, and one after an edit must run.
Before the requested sync, the in-memory host holds the branch's ref update
open for 30 s (`holdRef()` in `tools/fake-git-host.mjs`) while a compile is
clicked, and the compile must finish while the commit is still out. Every
sync already started lands first: a compile longer than the idle stretch
(`--etsii-machine`'s 20 minutes) leaves its idle sync uploading here, the
hold caught that one, and the clicked sync queued behind it took the
compile's writes, so nothing was left owed to check.
A third boot makes its pull fail and checks that nothing is committed at boot
and an edit reaches only the machine lane; it then compiles, digested, and
syncs, and the fourth boot's first compile, nothing changed, must run no
pass -- a session's usual first click. The fourth finds the third's edit
newer on the disk and commits it.
`--busytex` adds BusyTeX compiles, XeLaTeX and pdfLaTeX (about 340 MB of
packs, loaded in the tab); it needs `node spikes/tex/busytex.mjs` to have run,
and without it the smoke compiles nothing in the tab. It also compiles a
document whose `\IfFileExists{algorithm.sty}` only the engine's own lookup
asks about, and checks the package arrived through the service worker while
the engine ran, and that the page said so; `--no-remote` runs the tab's
engine without the endpoint (the package is then quietly absent), and each
BusyTeX compile's timing line says its compiles, engine runs, files handed
over and files fetched while it ran. With `--biber` its
pdfLaTeX lane also compiles the biblatex document through the page's biber,
after removing the machine lane's .bbl. `--resume` implies
`--busytex` and also uploads `texs/resume` and compiles it, BusyTeX taking
Lato whole from its container unpacked in the machine's memory (Font
Awesome 5 the packs carry), and checks the machine sync after stays small; `--rrd` implies it
too and compiles `texs/rrd/repo-as-root-disk.tex` under BusyTeX, which needs
IEEEtran, the algorithm styles and `IEEEtran.bst` from the machine's TeX tree,
and checks that they came from there and that no citation is left undefined.
`--inria` implies `--busytex`, uploads `texs/inria` and compiles its
beamerposter through BusyTeX's XeTeX first, while the machine has none of its
packages: it checks that Inria Sans and Fira Mono are set from their files,
that fontawesome7 and MnSymbol came from the machine, and that the poster
compiles in the tab with no errors. Then with XeLaTeX on
the machine, which installs fontawesome7, mnsymbol, inriafonts and fira (and
logreq, etoolbox) from the mirror -- so the machine sync after it is large and
not checked for size: 671 chunks, 167.75 MB, measured -- and checks for a PDF
with no errors and no undefined citation (two passes and bibtex, ~10 minutes). The poster is
edited from its upstream for this machine: `listings` for `minted` (minted v3
runs `latexminted`, a Python program, and the image has no Python 3),
biblatex's `bibtex` backend and `numeric` style for biber and APA, and Fira
Mono for Fira Code, which TeX Live does not carry. `--shell` compiles a
one-file `minted` document on the machine and checks that it fails with the
page naming the program it ran and why that did not work (see "Programs run
through shell escape"). `--real` uses a throwaway
`opencode-smoke-*` branch and deletes it (and its `-lease`) at the end. It needs
`spikes/tex/image/tex-disk.img` and Chrome (`CHROME` to override the path).
It ends with a `timings` block -- boot click-to-running, the first and second
machine compile click-to-PDF beside the chain's own total and pass times.
Each boot also logs its own `booted in N s: ...` line, step by step. Those are the numbers a boot or compile change is judged
by; the host's load moves them by tens of percent, so compare runs made on a
quiet machine, not one with an image build running.

## Boot and compile time

Measured, so do not undo these without measuring again:

- **editor.html loads the emulator when a boot needs it** (`loadV86()`,
  started beside the boot's first reads): libv86.js is 357 KB, and as a
  classic script ahead of the modules it held back every open, though most
  projects open without their machine. tex.html keeps its tag. The pages
  preload every module two or more imports below their own scripts
  (`<link rel="modulepreload">`), where each level was a round trip;
  `src/test-app-preload.mjs` reads each page's import graph, its import map
  included, and fails when the list and the graph disagree -- an import
  added deep down needs its line there.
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
  `prepare()` mounts all three in **one** console command and `release_()`
  takes them down in one (each target answers `was:`/`new:`/`down:` on a
  line of its own, the words in shell variables so the echo cannot answer);
  they were three round trips a mount, nine on every boot and on every
  compile after a sync. `src/test-alpine.mjs` runs both through a real
  shell with stub `mount`/`umount`, as well as through its fake.
- **A boot waits only for what it needs.** The page logs where each boot's
  time went (`booted in N s: branch, image, state, emulator, ...`,
  `stepTimes()` in the page), and the smoke test echoes it. Measured
  before/after in the smoke test (in-memory host, localhost; one run
  before, two after): reboots of a branch 5.5-5.8 s → 3.3-5.4 s (median
  3.6), a new branch's first boot 17.2 s → 7.9-10.2 s.
  What moved off the path:
  - *The lease.* The guest waited for `lease.acquire()` beside the restore;
    on github.com that is ~8 requests in a row, and on a new branch or a
    restore from the browser's copy it was the longest wait. The guest now
    waits for the restore only, and the lease is awaited just before the
    adoption commit, the boot's first write to the branch.
  - *What the machine can run.* `apk --version`, `pdflatex --version` and
    the engine probe were three chroots on the path, each a program's first
    start in the session: 2.8 s of a 5.5 s reboot. Boot now asks only the
    release (with the mount since, below); `probeMachine()` makes the
    chroot's mounts and asks the rest in one chroot once the page is
    running (1.4-2.3 s, in the background), then the install
    index and the warm-up start. A compile clicked first waits for the
    probe's lock or asks its own (`hasTexlive()`, `probeCompilers()`). A
    disk whose apk will not run now boots with a warning; it used to fail
    the boot, though only an install needs apk.
  - *The ring buffer.* `dmesg` into the Boot log (two commands and a read)
    runs when that tab is first shown (`captureDmesgOnce()`).
  - *Beside the branch's reads:* the holder name (`uniqueHolderName()`
    always waits its 250 ms when no tab answers), the v86 version, and the
    saved machine itself (~24 MB), fetched as soon as `image.json` names one
    and handed to v86 as `initial_state: { buffer }` -- v86's loader treats a
    buffer and a URL's download alike (raw zstd, same `restore_state`), and a
    buffer of the recorded size cannot be the missing file v86 retries
    forever. Not restored, the fetch is aborted.
  - *A second scan.* `openFile()` rescanned the project right after boot's
    own scan; boot opens with `{ refresh: false }`.
  - *Commands after the prompt.* Just after a restore v86 has compiled none
    of the guest's code: a command cost 0.2-0.4 s where a warm one is
    ~40 ms, and the chroot's three mounts, one command, still 1.1-1.5 s. So
    the clock, the mount and the release are one command (`openDisk()` in
    `src/guest/alpine.js`; the careful `fs.open()` only for a disk that will
    not mount that way); the chroot's mounts left the path for
    `probeMachine()`, which holds the guest first after boot, every chroot
    user putting them up itself when they are down, as after a sync
    (`ensureChroot()`, which takes the release boot read); `prepare()` and
    `release_()` read the mount table once and start no `mkdir` for a
    directory that is there; and the first file opens from the copy the
    pull read or the starter wrote (`openFile({ trusted: true })`), not read
    again on the path or checked behind it. Measured in the smoke test on a
    quiet machine, one run before and two after: reboots 4.1-4.9 s →
    1.9-3.2 s ("booted in"), the second boot click-to-running 5.0 →
    2.6-2.9 s.
  The first boot of a smoke run has one stall of ~5 s that lands in
  whichever step is running at the time -- `image` (the image's HEAD and
  `image.json`) in two runs, `mount` in a third -- and in no later boot of
  the run: a fresh headless profile's first seconds, by every sign, not a
  step of the page. Not measured further.
- **`guest/init` has no `sleep 1`.** `loglevel=1` keeps kernel chatter off the
  console; three boots sat at a clean prompt for 3 s afterwards.
- **The install index** comes from `owner.map`/`repo.json` beside the image when
  `image.json`'s `index` digests match them (`diskIndex()`), is parsed once
  when the served TeX Live index is identical, and loads in the background as
  soon as boot finishes (`autoInstaller()` caches the promise). It used to be
  4.7 s inside the first compile: 4.5 MB copied through the share, then the
  same bytes fetched and parsed again.
- **The engine is warmed after boot** (`alpine.warmEngine`, `warmEngine()` in
  the page, once `probeMachine()` has said TeX runs): one pass of a one-line document in a tmpfs over the chroot's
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
  risk. `spikes/tex/compile-cost.mjs` prices the same variants. Measured
  again on the ETSII thesis template (TikZ, pgfplots, circuitikz, 38 pages),
  the page's own machine in Chrome, full and draft passes by turns: full
  309 and 242 s, draft 332 and 338 s -- nothing saved. Its pass is TeX's
  own macro work, not the PDF's writing; the passes from scratch were 403,
  293 and 235 s here and 377, 307 and 236 s on a user's machine. What does
  help a document like that is the tab's engine (below), not the machine.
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
  **No tool is asked about before it runs**: one that exits 127 is missing
  (`tool-missing`), what it would have written owes no pass, and the machine
  is asked why, all missing tools in one `shellPrograms()` question -- no
  command, a TeX Live script never linked as one, an interpreter it lacks --
  which the page says with `machineReason()` in `src/tex/log.js`, the words
  the shell-escape notes use. Only biber used to be asked about, by a
  `command -v` before every run, and its note recommended `backend=bibtex`;
  a missing biber still ends the wait for citations (`citationsFinal`) unless
  the page's browser biber runner succeeds (`src/tex/biber.js`), in which case
  its 127 record is replaced by the run that produced the .bbl.
  **bibtex is one of these tools**: its `.bbl` is digested before and after
  like the rest. It used to run apart and owe nothing, so a `.bib` edit after
  a clean pass 1 (the previous compile's `.aux` and `.bbl` still there)
  stopped the compile with the old bibliography in the PDF. Whether it runs,
  and on which auxes, is one share script (`BIB_AUXES`,
  `bibliographyAuxes()`): any aux with a `\citation` is a reason to run, and
  every aux with its own `\bibdata` is run -- the job's, the ones it
  `\@input`s (chapterbib; an `\include` chapter records citations but belongs
  to the main bibliography), and root `*.aux` beside it (multibib's
  `\newcites` auxes, which the main aux never names). A root aux with its own
  `.tex`/`.ltx` is another document and is skipped. Each secondary `.bbl` is
  digested under `bbl:<aux>` (the job's stays `bbl`), so an unchanged one
  owes no pass, and `bibtex.runs` names each aux.
- **Undefined references alone do not hold the chain to the ceiling.**
  `There were undefined references` is LaTeX's end-of-run summary, printed
  while any reference is undefined, and the log parser classified it as a
  rerun request (`kind: "rerun"`; it is `"undefined"` now -- the rerun
  request is `Label(s) may have changed`). With it, a draft's one `\ref` to
  a label that exists nowhere cost 4 passes on every compile (fqdoa: two
  wasted passes of 90-120 s). Unresolved references or citations still owe
  a pass, unless the pass wrote back the very `.aux` it read, the tools owe
  nothing and LaTeX asks for no rerun: then the next pass would print the
  same, and the chain stops with an `unresolved` step naming them. The
  `.aux` digest before pass 1 rides `prepare()`'s command, after pass 1 the
  tools' question, and after a later pass is asked only while something is
  unresolved, so a document that settles pays no round trip for it.
- **An error does not end the chain while something still moves.** A
  document with one bad command stopped before BibTeX, its citations and
  contents never resolved. A pass that wrote a PDF goes on as a clean one
  does, unless it took over a minute (`ERROR_PASS_MS`) or Stop on first error
  is set: then the error is the answer.
- **A pass owes another for what it rewrote that LaTeX keeps quiet about.**
  A table of contents, the lists of figures, tables, algorithms and
  listings, and beamer's navigation are written at a pass's end and
  typeset by the next, and LaTeX prints nothing when one moves: a
  document's first compile showed an empty table of contents, and every
  later one the previous compile's. Their digests (`READ_BACK` in
  `src/tex/compile.js`) ride `prepare()` before pass 1 -- twelve hex digits
  each, so all seven fit the console's tail -- and the tools' question after
  it, and a later pass's question once a pass has written any; one rewritten
  with other bytes owes a pass (a `read-back` step). A document without any
  pays nothing. And a package's own request is read as one (`RERUN` in
  `src/tex/log.js`): rerunfilecheck's "Rerun to get outlines right", natbib's
  citations, hyperref's page labels, longtable's "Table widths have changed.
  Rerun LaTeX", biblatex's "Please rerun LaTeX". Their lines go on prefixed
  `(package)`, which the parser took for a file opening, so each warning
  ended at its first line and only LaTeX's own words counted
  (`joinContinuations()`). biblatex's "Please (re)run Biber ... and rerun
  LaTeX afterwards" is a tool's request, not a pass's: counted, a machine
  without biber would run every compile to the ceiling. A request still
  pending at the ceiling is said in the console.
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
  `scan()` (one round trip, as `list()` is, with each file's size and
  nanosecond mtime) decides which files to re-read; the rest come from a
  cache keyed by the emulator, BusyTeX's, and a deleted
  file drops out of it. A rewrite that keeps size and mtime (`touch -r`,
  `cp -p`) is not seen -- make's trade. BusyTeX copies what it is given (a
  `postMessage` with no transfer list), so the cached buffers are never
  detached; keep it that way.
  The files that moved come back as **one archive** (`readMany()`), where
  the first compile of a session read them a file at a time, and the PDF,
  log and synctex go back as one (`apply()`). A file the scan listed and
  the archive lacks was deleted in between and is left out.
- **A listing is one command.** `scan()` and `list()` each sent a `mkdir -p`
  of the project before their `find`, two round trips where one is enough:
  the directory is on every disk but a blank one's first look, so the
  `mkdir` runs only after a `find` that failed (`findOrMake()` in
  `src/tex/files.js`). They run on the boot's path, after every compile and
  file operation, and in every WASM compile.
- **BusyTeX leaves out engine runs that would repeat the one before**
  (`src/tex/busytex-runs.js`, applied to the pipeline by the page's worker
  wrapper). The pipeline has one shape for every document: pdfTeX once in
  batchmode, up to three more passes while the log asks for one, and a last
  nonstopmode pass after the batchmode pass that settled -- three engine
  runs for a one-page document, four for a draft with a dangling `\ref`
  ("There were undefined references" is one of its rerun patterns). A run
  whose files are, byte for byte, the ones the run before it read, when
  that run wrote back what it read, would write the same files again, and
  the pipeline is handed that run's answer instead: 3 → 2 runs and 4 → 2
  (`src/test-tex-busytex.mjs` plays the loop over a fake filesystem). Only
  the interaction mode and pdfTeX's default `--output-format=pdf` may differ
  between the runs compared; the hook is `_run_cmd`, which every run passes
  through with the filesystem it uses, so a module the pipeline reloads is
  covered, and it decodes pdfTeX's `^^xx` `.aux` escapes before bibtex8 too.
  BusyTeX also compiles `verbose: "silent"`: "info" ran every engine with
  `-kpathsea-debug 32`, a line for every file a pass looked up, each one a
  message posted to the page. And the page parses the last engine run's
  LOG alone (`texLogOf()` in `src/tex/busytex.js`): BusyTeX's `log` is every
  run's record, in which the transcript appeared twice -- pdfTeX's
  nonstopmode pass prints it to STDOUT, and xdvipdfmx's record reads the TeX
  log as its own -- so every error, warning and undefined citation counted
  twice. `<job>.log` on the disk is that log; the whole record goes to the
  page's Log tab. Measured in the smoke test (`--busytex`, its small
  project, one run before and three after): pdfLaTeX 1,214 ms with three
  engine runs → 551-821 ms with two and one left out; XeLaTeX's first
  compile of a session, two runs either way, 11.4 s → 4.9-6.9 s.
- **A biblatex document's first BusyTeX compile is one engine run.** The
  page's biber makes the .bbl from the .bcf the first compile writes, and
  the second compile starts from an empty project directory; the first ran
  its whole pass sequence anyway, every pass typesetting citations that
  could not resolve yet. The ETSII thesis template was six engine runs (50 s
  in `--etsii`), three of them those. When a source loads biblatex, the
  first compile is sent with `rerun: false`, the run that writes the .bcf
  alone; without a .bcf after a run that worked (biblatex's bibtex
  backend), the whole compile follows, and a run that failed is the answer.
  So does the whole compile when the page's biber fails: that one run
  resolved no reference either, so its PDF is no compile's answer. The
  compile after biber is outside biber's `try`: an engine crash there is
  the engine's (`engineCrashed`, the machine fallback), not a biber failure
  with the first run's PDF shown.
- **What a format loses is held back from the dump** (`HOLD` in
  `src/tex/preamble.js`, TeX read before mylatexformat, for the machine's dump
  and the tab's): pgf writes a shading into the PDF the moment it is declared
  -- TikZ's fadings library and `tcolorbox[most]` declare twelve, beamer
  themes some -- and a format keeps the number of an object that is in no
  file. pdfTeX crashed at the first one used. On the machine that was exit
  code 139, a PDF of 208 bytes and no error in the log, so the pass counted as
  clean and every later compile did the same; in the tab it crashed the
  engine. The declarations, the fadings made of them and pdfcol's colour
  stacks (a breakable tcolorbox's) now run where the body starts, in the run
  that loads the format. Each shading is worked out at both moments and a
  difference (a colour redefined later in the preamble) is an error, so the
  pass is run without the format; a colour stack must get the number it had.
  A pass whose exit code is a signal's is a failed one whatever its log says
  (`crashed()` in `src/tex/compile.js`), and its PDF is not shown.
  `formatKey()` carries a number for the way formats are dumped: raise it when
  HOLD changes, or this browser's kept ones stay as they were. Measured: a
  breakable tcolorbox page's pass on the machine 14.1 s → 5.2 s; in the tab a
  tcolorbox page's run 0.88 → 0.42 s, one of TikZ, pgfplots, tcolorbox and
  hyperref 2.1 → 0.6 s, a six-page CV 1.2 → 0.54 s. Every PDF was compared
  with one made without the format (`samePdf()`). Not held: an object a
  package makes itself with `\immediate\pdfxform` or `\pdfobj`; its format is
  refused.
- **The tab dumps a preamble format too** (`src/tex/busytex-format.js`,
  mylatexformat, in the engine's memory for the session): between compiles, a
  second after one that settled, the preamble is dumped and the last run is
  made again with it; the format is used only when that PDF holds the same
  objects as the one shown (`samePdf()`: dates, the ID, font labels and
  repeated colour operators apart) and the run was at least 10% faster.
  Refused otherwise, for that preamble. Measured in headless Chrome: a
  pgfplots page's recompile 1.1 s → 0.33 s, a beamer deck 1.1 s →
  0.34-0.40 s. An error under a format is run again without it. A trial that
  crashes the engine refuses the preamble and takes a new engine
  (`freshEngine()` in `busytex-runs.js`), and a compile that crashes under a
  format is made again on a new one: the crash used to be left for the next
  compile to fail on. **Draft
  figures were measured and rejected**: the journal sample gained nothing
  beyond the noise. **Only the open chapter** (`#onlyChapter`, the tab's
  engine, never remembered) puts `\includeonly` on the main document's first
  line: 4.3 s → 1.7 s on a made chaptered document; Publish is off for its
  PDF. **Auto-compile turns itself on** for the tab when a compile took under
  4 s (`AUTO_COMPILE_MS`), only while the user has chosen neither
  (`tex.autoCompile`), and an automatic compile never opens the log view.
- **A BusyTeX compile starts where the job's last good one ended.** Every
  compile began from an empty project directory, so an unchanged recompile
  ran its whole pass sequence again. The worker now reports what a compile's
  runs wrote that a pass reads back (`generated`: the .aux and those of
  `\include`d files, the contents lists, the outline, a custom list such as
  the ETSII template's `.locode`, bibtex8's .bbl) and whether its last run
  wrote back what it read (`fixed_point`); the page keeps them per job and
  engine, with the .bbl its biber made, and hands them to the next compile,
  over any disk copy of the same name (the machine lane's .lof is older or
  another engine's). Its first run then reads what it will write, and
  `busytex-runs.js` leaves out the rest; for a biblatex document whose
  biber makes the same .bbl, the first compile's run is the compile. A
  compile that failed carries nothing, so the next starts from scratch, and
  so does one after Clean (`forget()`). `.bcf` and `.run.xml` are not in
  the comparison: biber's and latexmk's to read, no run's, and a compile's
  first run writes a .bcf it was not handed, which counted as a change and
  kept every biblatex document from its fixed point. **What was handed over
  is reported again** (`handle.carried` in `busytex-runs.js`): counted as an
  input like the sources, a carried file the next run left unchanged was in
  no `generated`, so it was dropped, and every second compile started from
  nothing; the labels an `\Sref` project hands over went the same way. And
  bibtex8's decoded `.aux` is put back raw once it has run: left decoded, it
  never equalled what pdfTeX writes, and the run after was never left out.
- **A tab compile with nothing changed runs no engine, and a new session
  starts where the last one ended** (`src/tex/busytex-results.js`). The
  fixed point above still cost one engine run a click, and the carried files
  were the page's memory. Now each good compile leaves, per project,
  document and engine, the files a pass reads back and, when it owed nothing,
  its PDF, SyncTeX and log beside a SHA-256 over everything it read: the
  project's files, the engine's build (SOURCE.txt), and the TeX tree
  (`stamp()`: the mirror's index, or on the machine its package databases,
  `treeStamp()`). `compile({ keep })` asks before it loads the engine. An
  answer is kept only when another compile would print the same: no error, the
  runs at their fixed point, no file named missing, nothing the mirror failed
  to give (`tree.incomplete`), and biber's `.bcf` as biber read it, which is
  no TeX run's to read, so the fixed point says nothing of it. One chapter
  alone is never an answer. A failed compile and Clean drop the record.
  Written 2 s after compiles pause, and when the tab is hidden; IndexedDB
  `rrd-results`, 20 documents, 128 MB, an answer over 32 MB left out; signing
  out empties it. As with latexmk, a document that prints the date is not
  recompiled for it. Raise `RESULTS_VERSION` when the way the runs are made
  changes what they print. On the machine the PDF is written back only when
  the disk holds another. Measured on the ETSII thesis template (38 pages),
  headless Chrome, one run, click to PDF: from nothing 51.0 s; unchanged
  13-15 s before, 0.5 s now; a project reopened, unchanged, 0.5 s; reopened
  and edited 15.8 s, against 55.6 s with nothing kept.
- **The machine chain reads in archives too** (`readMany()` in
  `src/tex/compile.js`): the root `.tex` sources in one command before the
  passes (they were a `read()` each, for an xref scan that finds nothing in
  a single-document project), the log after each pass in one where `read()`
  was two, and after the passes the artifact and its synctex together --
  with the `.aux` and the readers' xref files only when a document waits
  for this one's labels; the `.aux` used to be read on every clean compile.
  The page's own single reads on the boot and compile paths (`openFile()`,
  `usablePreamble()`, `resolveMain()`'s candidates, `commitProject()`) go the
  same way. **`readMany()` leaves out whatever tar could not read, for any
  reason**, so absence is not proof a file is gone: `commitProject()` asks
  `maybeRead()` about each path the archive lacks before sending it as a
  removal, since a removal deletes the file from the branch. Measured in
  the smoke test, the chain's own overhead (its total less its passes)
  went from 1.2-1.5 s to 1.0-1.1 s a compile. And a pass that fails with
  the preamble format is not run again without it when the failure is a
  missing file: everything the dump read was there, the install loop is
  the answer, and the format-less pass failed the same way, a whole pass.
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
- **The PDF is on screen before the first click.** Once the boot's probe
  says the machine has TeX, and before the warm-up takes the guest,
  `showLastPdf()` looks for the main document's PDF: with a digest this
  browser kept (below) and a disk that still matches it, a quiet
  `runCompile({ onlyIfCurrent: true })` answers as a click would --
  Download and Publish follow it -- and it is never a compile: no digest or
  no match, it returns without a pass, and a click during the look is held
  and run when the look ends (`compileAfterCheck`). Otherwise the disk's
  PDF and synctex are read in one `readMany()` and shown as the last
  compile's, said so in the viewer's notice, with Download and Publish
  left for a compile. In the smoke test: 0.2-1.2 s after the probe. And
  `showPdf()` asks pdf.js for every page at once (`Promise.all` over
  `getPage()`) where it asked one at a time before the viewer appeared.
- **A compile that would change nothing is not run.** On a user's machine
  the ETSII thesis's first compile after a boot, nothing changed since its
  last, was a 335 s pass that wrote the PDF already on the disk -- the
  usual first click of a session. A machine compile that ended with
  nothing owed (the loop's own fixed point: no error, no rerun asked for,
  no tool or read-back file owing one), its PDF written, and whose passes
  took at least 30 s (`DIGEST_AFTER_MS`), digests what it left
  (`projectDigest()` in `src/tex/compile.js`, one command after the
  passes): every project file by content, a `.git/` pruned, and the TeX
  tree's `texlive.tlpdb` and `texmf-dist/ls-R` by size and time, which an
  install moves. The page keeps the digest in this browser (localStorage
  `tex.upToDate`, under the format key, the newest 32), and before the next
  machine compile of that document with that compiler asks the disk for it
  first (`upToDate()`): the same, and the PDF, synctex and log on the disk
  are the compile's answer -- no pass, no format restored, nothing written,
  nothing synced; different, and the record is dropped and the compile
  runs. By content, not by time: a same-size edit saved in the second the
  compile ended has the same whole-second time, and a record that took it
  for unchanged would show a stale PDF as current. A digest reads every
  project file after such a compile and before the next, so passes of
  seconds are not digested. Never for cross-document xref projects (their
  freshness is the xref files' times) or DVI engines (the converter writes
  the PDF after the passes); Clean drops the record. Like latexmk, a
  document whose output moves with the clock (`\today`) is not recompiled
  for it; Clean does that. The smoke test checks it within a session and
  across a reload, with the threshold lowered for the starter. Measured
  there (its small project, one run, on a host short of memory): the
  digest 67 ms; a compile with nothing changed 0.2 s click to PDF, and a
  new session's first, nothing changed, 0.9 s (the check 0.3 s of it).

- **A boot on the image restores a saved machine instead of booting the
  kernel** (`spikes/tex/boot-state.mjs`, `bootState()` in `src/tex/profile.js`,
  `fromState` in the page). The kernel was 4.4 s of wall clock in Node and
  5-11 s in Chrome, and none of it depends on the branch: the guest does not
  touch `/dev/sda` before the page mounts it. v86 saves memory sparsely, so a
  1 GiB machine at its prompt is ~50 MB of state, 24 MB as zstd, and restores
  to a working prompt in 0.7 s (cold boot on the same host: 7.8 s). Rules:
  restored only when image.json's `state` names this page's v86 build
  (and with the shell's serial port only when it says `uart1`), fetched
  under the name the record gives it (`boot-state-<sha256>.zst`,
  `stateUrl()`; `boot-state.zst` is kept beside it for older pages):
  the asset host serves it as immutable for a year, so a new state under
  the old name went unseen, and image.json is asked again on every load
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
`cas-probe.mjs`) write real data and spend real rate limit; `docs/repo-as-root-disk.md` says
how to shrink them. Use a repo you do not mind filling with junk.

## Style and conventions

- **Colour contrast is WCAG AA in both themes, on every page.** Text 4.5:1
  (3:1 at 24px, or 18.66px bold), icons 3:1, against what is behind them.
  `tools/contrast.mjs` measures it in the page (`contrastAudit()`, and
  `auditBothThemes()` switching the theme as the page does); smoke-projects
  runs it on the sign-in card, the list, Share, the compiled editor, the log
  view and Review, and smoke-tex on tex.html, each light and dark. The four
  pages share one palette: muted ink is `#5F6B67` in light (it was
  `#6E7C78`, 3.3-4.2:1), the warning `#876118`, placeholders the muted ink
  (the browser's `#757575` failed both themes); on the accent's tint and the
  PDF pane's grey, where the muted ink falls short, use the secondary ink. A
  new colour, or a new surface under old text, must pass the audit in both
  themes, and a theme chosen in the page must look exactly as the system's
  same theme does.
- No em dash in what the pages say: a comma, a colon or parentheses
  (`src/test-app-text.mjs` reads every page and its scripts).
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
- No biber in the image. The prepared Alpine 3.24 image and its rootfs ship
  no biber package for x86, so it cannot be installed from the baked mirror
  either. Both compile lanes run BusyTeX's standalone biber WASM in the page
  for a .bcf (`src/tex/biber.js`, `src/tex/biber-worker.js`): the .bcf and the
  project's .bib files go to a worker, its .bbl comes back, and the next pass
  typesets it. Nothing is installed and the image's identity -- which every
  branch's manifest names -- does not move. A checkout without BusyTeX's
  assets (`spikes/tex/image/busytex/`, built by `node spikes/tex/busytex.mjs`)
  still gets the old answer: biber exits 127 and the page names it missing
  with the machine's reason; the BusyTeX lane cannot start at all.
- BusyTeX compiles with what the machine has or the mirror's containers
  carry, and no more. On the `texs/` samples: `uniTS`'s physics and
  interval and `inria`'s multiobjective are in the image's tree; `inria`'s
  MnSymbol and fontawesome7, `cv`'s raleway, `template`'s sourcesans and
  `personal`'s simpleicons and fontawesome are font packages outside the
  image (collection-fontsextra) whose containers would be unpacked whole --
  verified for Lato only, whose map pdfTeX found. Not measured for the
  others, whether pdfTeX finds their maps included. A container is unpacked
  again each session: the tmpfs is memory, and the page keeps nothing
  between sessions.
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
