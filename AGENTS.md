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
src/device/       the five-operation device contract + memory.js and nbd.js
src/guest/        driving a guest shell: runner, control (client), fs, alpine, net
src/net/          the tab's TCP/IP stack and the allowlisted outbound gateway
src/tex/          project.js (the project lane), files.js (workspace), compile,
                  log, packages, profile (image geometry), synctex, editing
                  (editor bookkeeping, scan diffs), maindoc (main document),
                  viewer (PDF viewer layout, zoom, search), assist (completion,
                  outline, word count, spellcheck exclusions), history (versions,
                  line diffs), lint (chktex), syncplan (which lane syncs when)
src/ui/           terminal renderer and keyboard mapping
src/analysis/     measurement harnesses behind the paper's tables (some need tokens)
app/tex.html+tex.js    the LaTeX app (the main thing being built)
app/index.html+app.js  the older general app (blank Alpine machine, Serve/Repo panels)
app/idp.js        test identity provider: public signing key, do not trust
net-sw.js         service worker that serves a machine; at root so it can claim root
guest/            kernel + initramfs sources (init, build.mjs) for the machines
spikes/tex/       TeX image pipeline: prepare.mjs, build-image.mjs, pack-image.mjs
texs/             sample documents baked into the TeX image's /project
tools/            bridge.mjs (loopback reach into a machine), fake-github.mjs
traces/, spikes/*.csv   captured measurements; do not regenerate casually
vendor/           redistributed third-party material; see NOTICE, keep licenses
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
  `node spikes/tex/prepare.mjs` (fetches packages, ~350 MB, gitignored) then
  `node spikes/tex/build-image.mjs`; `node spikes/tex/pack-image.mjs` writes
  `spikes/tex/image/parts/` and updates `image.json` (both gitignored but
  required to serve the image; the page falls back to the raw file without them).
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
that shape when adding one. Current state: 34 suites, 2163 assertions, no
network, no tokens (`test-fake-github.mjs` self-skips with a reason when there
is no POSIX shell).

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

## The TeX app (the thing being built)

`app/tex.html` + `app/tex.js`, served at `/app/tex.html`. One page = one tab =
one machine (a v86 emulator), the disk committed to a branch the user picks.

Boot, in order: resolve the branch; if it exists, read tree + manifest and
hydrate the disk from the chunk objects; pull `project/` files into the guest's
`/project` over 9p; if the branch exists but has no project files and the
workspace is non-empty, adopt them (the commit message is *"project: initial
import from the machine"*). Adoption is gated on the branch **existing** -- a
fresh branch must let the machine establish first, or the first commit would be
project-only and the tree would be wrong from birth.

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
that points back. Do not make passes change to chase `\Sref` warnings: they
are not rerun-fixable, only data-fixable.

The guest has `rrd` (a shell script over wget, baked onto the TeX disk) for
`status`, `url`, `serve`, `unserve`, `sync`, `publish` -- `publish` writes the
site to `<branch>-site` as ordinary files, a separate lane again, never the
machine's ref.

Dev loop: there is no HMR. After changing anything under `app/`, the user
reloads the page. A machine that is mid-session keeps its state on the branch,
not in the tab, but the tab holds the only device -- closing it before syncing
loses the dirty set by design (that is what Save is for).

## Booting the page in a browser

The suites never boot a machine, and two bugs reached a real tab because of it
(a setTimeout called off its window; a token header fetch refused). After a
change to `app/` or anything the page drives, run the smoke test:

```
node tools/smoke-tex.mjs          # in-memory GitHub (tools/fake-git-host.mjs)
node tools/smoke-tex.mjs --real   # github.com: GITHUB_TOKEN + RRD_REPO=owner/repo
```

It serves the repo with Range support, boots the page in headless Chrome from
the local TeX image, edits, waits for the autosave lanes, compiles, syncs and
opens history, checking the branch after each step. `--real` uses a throwaway
`opencode-smoke-*` branch and deletes it (and its `-lease`) at the end. It needs
`spikes/tex/image/tex-disk.img` and Chrome (`CHROME` to override the path).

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
- No biber. Alpine v3.20 (the image and the vendored rootfs) has no biber for
  x86, and v3.21's biber 2.20 needs biblatex 3.20 (v3.21 ships 3.19) and Perl
  5.40 (the image has 5.38), so it cannot be added to the served extras
  either. Documents that need it are detected and told to use
  `backend=bibtex`. Getting it means moving the whole stack, rootfs included.
- The image has no chktexrc. chktex runs on built-in defaults, so three of its
  checks that misfire on correct LaTeX are switched off (`src/tex/lint.js`).
- `spikes/tex/image/` (including `image.json` and `parts/`) is gitignored; a
  deployment that serves the TeX app needs those files present beside the page.
