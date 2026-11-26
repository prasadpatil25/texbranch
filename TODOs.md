# TODOs

Work proposed but not yet done, with the reasoning behind each item so it can
be picked up cold. The first section comes from a comparison with
[TeXlyre](https://github.com/TeXlyre/texlyre), a local-first LaTeX/Typst
editor; the second from the boot/compile performance pass recorded in
AGENTS.md ("Boot and compile time"). Ordered by value within each section.

## How TeXlyre stores projects, for reference

Read from its source at HEAD, not from its docs alone:

- One IndexedDB database per project, `texlyre-project-<id>`, with a `files`
  store keyed by `id` and indexed by `path` (`src/services/FileStoreService.ts`).
  A `FileNode` carries `path`, `content` (string or ArrayBuffer), `size`,
  `lastModified`, `isDeleted` and an optional `documentId`.
- Text files with a `documentId` are also Yjs documents, each persisted with
  y-indexeddb in its own database (`texlyre-project-<id>-yjs_<docId>`), plus a
  metadata doc (`ProjectDataService.ts`); `DocumentFileSyncService.ts` writes
  the Y.Text back into the `files` store.
- Collaboration is Yjs over y-webrtc; binary files go peer to peer through
  FilePizza. No project content passes through their servers.
- Git is optional: isomorphic-git on LightningFS for local history
  (`GitService.ts`, `GitFileSystemService.ts`), and backup plugins for
  GitHub/GitLab/Gitea/Forgejo over REST (`extras/backup/*`; the GitHub one
  commits with `base_tree`).
- Also: File System Access API folder linking, zip import/export with a
  manifest (`BackupLayoutService.ts`), PWA/offline, WASM-only compiles
  (SwiftLaTeX, BusyTeX, typst.ts).

The difference that matters: TeXlyre's source of truth is the browser and git
is a backup. Ours is the branch, reached through a VM's ext2 disk, and the
browser holds nothing durable. What we have that it does not -- full TeX Live
2026 with an offline tlmgr mirror, a shell, a reproducible machine, branches a
human can read, no IndexedDB quota -- is worth keeping; the items below borrow
what it does better without giving those up.

## From the TeXlyre comparison

### 1. A durable browser copy of unsynced edits

**Done** (`src/tex/journal.js`, `src/test-tex-journal.mjs`, the smoke's
fifth boot; AGENTS.md, after "Dev loop"). Editor saves only: an upload's
bytes are the user's own files, and a terminal command's are the machine's.

**Problem.** Closing the tab before a sync loses the dirty set; AGENTS.md
accepts this "by design". An edit reaches the guest disk after 2 s
(`SAVE_DEBOUNCE_MS`) and the branch after 15 s (`SYNC_DEBOUNCE_MS`); a crash,
a closed laptop lid or a killed tab inside that window loses it.

**Partly:** the page now asks before it is left ("Leave site?") with
unsaved text, failed saves or files the project lane owes. That covers a
deliberate close or reload, not a crash or a killed tab, which still lose
them.

**Proposal.** A write-through journal in IndexedDB (or OPFS), keyed by
`owner/repo`, branch and path, holding the bytes of every project file saved
and not yet committed by the project lane. Clear an entry when
`commitProject()` lands it. At boot, after `projectModule.pull()`, compare the
journal with the pulled index: entries newer than the branch are offered for
restore (write them to the disk and mark them dirty), entries the branch
already has are dropped.

**Constraints.** Touches neither git lane, so the two-lanes invariant is
unaffected. The journal must never be read as the branch's state -- only as
"edits this browser made that the branch may lack". Guard it with the holder
name or lease so two tabs on one branch do not restore each other's edits.
New suite (`src/test-tex-journal.mjs`) with a fake IndexedDB.

**Cost.** Small and self-contained. Do this first.

### 2. Let the WASM lanes run without booting the VM

**Problem.** BusyTeX and Tectonic run in the tab, but they read and write the
project through the guest's 9p share, so a WASM-only user still waits ~10 s
for a VM boot before editing or compiling.

**Proposal.** Keep the project in the browser store (item 1, grown into the
working copy) and sync it through the `project/` lane directly. Boot the VM
lazily: only when the machine engine is chosen, the terminal is opened, a
package must be installed with tlmgr, or the machine lane has something to
commit. Hydration and the lease stay as they are for those cases.

**Constraints.** A branch still needs a manifest before a project-only commit
(AGENTS.md: a fresh branch must let the machine establish first), so a new
branch either boots once or the machine lane learns to establish without a
running guest. Xref (`src/tex/xref.js`) already runs in the page; the chain
around the WASM engines must stop assuming `guestRun`.

**Cost.** Large; the biggest perceived speed-up available.

### 3. Browser-side text as the source of truth while the VM runs

**Problem.** Every file open and save crosses the share and the console:
`read()` is three guest round trips and `write()` two.

**Proposal.** Hold project text in the browser store and push changed files
to `/disk/project` in one batch before a machine compile, terminal command or
machine sync; pull back what the guest changed using the existing `scan()`
diff (`guestChanges` in `src/tex/editing.js`).

**Constraints.** Builds on item 1. The machine lane must not snapshot the disk
with browser-only edits outstanding, so flush the batch before
`machine.sync()`.

### 4. Zip import and export

**Import done:** a lone `.zip` uploaded or dropped on the tree is offered
unpacked (`unzip()`, `projectEntries()` in `src/tex/zip.js`).

**Export done:** Download .zip (`src/tex/zip.js`, deflated where it helps,
UTF-8 names), carrying what `project/` on the branch would. Import is open:
a .zip dropped on the file tree could be unpacked into the project, with a
reader like the one `src/test-tex-zip.mjs` has and `DecompressionStream`.

A project as a `.zip` in and out -- for moving work to and from Overleaf or
TeXlyre and for an offline copy. Cheap: the file list and bytes already exist
(`texFiles.list`, `read`, `write`). Exclude build outputs with
`isBuildOutput()`.

### 5. Optional local-folder link (File System Access API)

Mirror the project to a folder on the user's disk, so their own tools and
cloud-sync clients (Dropbox, Drive) see it. Chrome/Edge only; Firefox and
Safari lack the API or restrict it, so it must stay optional. Conflicts
between the folder and the branch need the same rule as item 1: the branch
wins, local differences are offered, never silently applied.

### 6. Real-time collaboration (deferred)

Yjs over WebRTC would give TeXlyre's multi-writer editing, but it conflicts
with the one-writer lease and the machine lane. If ever wanted, scope it to
`project/` files as an optional layer, with the VM following a single
designated writer that holds the lease. Do not start without a design that
keeps the lease's guarantees.

**Not to copy:** committing with `base_tree`. Our machine lane garbage-collects
chunk objects by omission, and AGENTS.md rules `base_tree` out.

## Performance follow-ups

Measured candidates left after the boot/compile pass (numbers in AGENTS.md).

### 7. Combine each chroot mount into one guest command

**Done:** one command for all three mounts, and one for `release_()`; see
AGENTS.md ("Boot does not rewrite"). Since then off the boot's path
altogether (`probeMachine()` makes them after boot), with the mount table
read once and no `mkdir` for a directory that is there.

`alpine.prepare()` spends three round trips per mount (check, `mkdir`,
`mount`), nine in all, and runs after every full sync before the next compile.
One command per mount is ~0.25 s per compile-after-sync. The scripted guests in
`src/test-alpine.mjs` model each command separately, so the fakes need to
learn the combined form; keep the "preparing twice mounts nothing again"
assertion.

### 8. Fold `test -f` and `cp` in `read()`

**Mostly done another way:** the compile chain and the page's boot and
compile paths read through `readMany()` (one command); `read()` itself is
unchanged, and the other callers still pay its two round trips.

A read is `test -f`, `cp`, then the share drop; `cp` alone can report a
missing file (classify "No such file" / "can't stat" / "omitting directory" as
MISSING). One round trip less per read, ~5 per compile. Most of
`src/test-tex-compile.mjs` and `src/test-tex-files.mjs` route on the separate
`test -f`, so this is mostly test work.

### 9. Batch the post-pass reads in `compile()`

**Done**, except the artifact's signature, still its own command: the PDF
(or DVI), synctex, and -- for a reader -- the `.aux` and xref files are one
`readMany()`; see AGENTS.md ("The machine chain reads in archives too").

After the last pass the chain makes ~10 round trips: the artifact signature,
the PDF, the synctex and the aux, each read separately. One guest command can
stat the artifact and copy all four to the share; then read each and drop the
shares. Same test-fake caveat as item 8.

### 10. Question whether sync must release the chroot mounts

`releaseChrootMounts()` says proc/sys/dev would otherwise be "committed", but
mounts are not stored in ext2 and the guest lock already keeps chroot
processes from running during a snapshot. If that holds, sync could leave
them mounted and item 7 would matter far less. A design change: confirm the
original reason (AGENTS.md mentions a pass running with no `/dev` and creating
a file on the disk) before removing it.

### 11. Kernel boot -- mostly done

**Done:** a boot on the image restores a machine saved at its prompt
(`spikes/tex/boot-state.mjs`), 0.7 s to a working prompt against 7.8 s
booting; see AGENTS.md. The saved state turned out to be ~50 MB raw, not a
second 1 GiB buffer, because v86 saves memory sparsely.

**Left:** a blank-disk boot (no image) still boots the kernel. Running v86 in a
Web Worker would help that and every compile: on the main thread v86 shares
time with the page, and Chrome limits synchronous WebAssembly compilation
there, which v86's JIT relies on -- a plausible cause of Chrome being ~2x
slower than Node. The uncompressed initramfs and `8250.nr_uarts=1` measured
within noise and only matter to a blank-disk boot now.

### 12. Housekeeping

- `spikes/tex/image/prev/` holds the previous image build (2.5 GB,
  gitignored); delete it once no branch needs that build.
- **Done:** `pack-image.mjs`'s parts are booted (`use_parts`) when image.json
  names the build they were cut from, with `guardPartReads()` against
  libv86's part-file read ordering.

### 12b. Left from the second boot/compile pass

Found while measuring, not done; each is small and stands alone. (Carrying
a BusyTeX compile's read-back files into the next was here; done, see
AGENTS.md.)

- **The carried files across sessions.** They live in the page's memory,
  so a new session's first BusyTeX compile starts from scratch again;
  IndexedDB (as `formatStore` keeps preamble formats) would keep them.
- **One question after pass 1, not two.** `toolState()` and
  `bibliographyAuxes()` are separate share scripts after every pass 1 (the
  scan runs whenever bibtex may, which is every compile); one script
  answering both saves a round trip a compile. The fakes in
  `src/test-tex-compile.mjs` route on each script's arguments.
- **`written()` inside the last question.** The artifact's signature is
  its own command after the passes; when the compile ends after pass 1 the
  tools' question could carry it.
- **The pull and the scan at boot as one command** (`pull()` reads the
  disk's copies with `tar`, then `refreshFiles()` lists with `find`): about
  0.3-0.7 s of a reboot, every guest program being cold just after a
  restore.
- **Done:** `showPdf()` asks for every page at once.
- ~~**`showPdf()` asks pdf.js for its pages one at a time**~~ before the first
  is drawn; for a long document `Promise.all` over `getPage()` would cut
  the wait before the viewer appears.
- **Done:** the disk's PDF at boot (`showLastPdf()`; AGENTS.md).
- ~~**The disk's PDF at boot, without a click.**~~ A machine compile with
  nothing changed is now answered from the disk (`upToDate()` in
  `src/tex/compile.js`), but only when Compile is pressed; the page could
  ask the same question once the boot is done and show the PDF before the
  first click: about 0.3 s on the smoke's project (the digest 67 ms). The
  30 s threshold (`DIGEST_AFTER_MS`) is cautious for that cost and could
  come down once the digest is measured on a large project with images.
- **The same answer for the tab's engine.** A BusyTeX recompile with
  nothing changed is one engine run (15 s for the ETSII thesis); the
  carried files' digests would make it none.

## From the image and compile suggestions

1. Preamble format (mylatexformat) -- **done**: ~20% per pass on fqdoa
   (167.2 s to 134.2 s from clean), same output.
2. Draft-mode earlier passes -- **measured and rejected**: at most 7-10%,
   within noise, and a wrong guess costs a whole pass.
3. A smaller TeX file index -- **measured and rejected**. `kpsewhich
   -var-value TEXMFDIST`, which searches no index, took 0.35-0.39 s, the same
   as a real lookup (0.37-0.40 s); `ls-R` is only 688 KB. The per-process cost
   is kpathsea starting up (process start, `texmf.cnf`), not the index, so a
   smaller tree would save nothing and cost packages.
4. Saved machine state -- **done** (item 11).
5. Kernel tweaks -- **superseded** by 4 for image boots (item 11).
6. Compressed image parts -- **done** (item 12).
7. TeX Live mirror off the disk -- **done**: the image bakes the index only;
   containers are fetched from the app's origin on first use and kept.
8. Laying out a compile's files together on disk -- **open**, lowest value
   now that the first reads are prefetched.

## Our own TeX distribution around BusyTeX

Not a new engine -- pdfTeX, XeTeX and LuaTeX are decades of work and nothing
here needs another -- but our own distribution and driver around TeX Live
2026's engines: the BusyTeX binary, one TL2026 tree served file by file, the
machine as the fallback for what needs an OS. Phases in order; each depends
on the one before unless it says otherwise. Effort figures are estimates, not
measurements.

**What the vendored binary already has, unused** (TeXlyre assets-v1.4.1):

- an on-demand kpathsea fetch: on a miss, a synchronous XHR to
  `TEXLIVE_REMOTE_ENDPOINT/<format>/<name>`
  (`spikes/tex/image/busytex/busytex.js:6985`), and `kpse_remote_register` /
  `kpse_remote_register_misses` to seed it. `src/tex/busytex.js` never sets
  the endpoint;
- JS shell-escape handlers, `register_shell_handler(cmd, fn)`
  (`busytex.js:6928`; the worker's `load_shell_handler_script`);
- biber.wasm (9.6 MB + 21 MB data), which both compile lanes reach through
  the page's runner when a .bcf appears (`src/tex/busytex.js`, `src/tex/biber.js`);
- LuaHBTeX and LuaTeX drivers (`busytex_pipeline.js:268`), which `DRIVERS`
  does not route.

The inputs for the tree are already downloaded: the Alpine texmf-dist APKs
(`spikes/tex/packages/`, 734 MB) and the mirror's 1548 containers
(`spikes/tex/tlnet/archive/`, 1.1 GB).

### 13. Spike: compile with no pack, files fetched on demand

**Problem.** Everything below rests on two unknowns: how many requests a
compile makes through the remote hook, and whether a service worker sees the
synchronous XHR of BusyTeX's worker.

- [ ] Serve a tiny static `<format>/<name>` endpoint from a few extracted
      files; set `remote_endpoint`; preload no pack.
- [ ] Compile `texs/journal`: count requests, hits vs misses, bytes, time.
- [ ] Check that the hook fires for every format a compile needs, the `.fmt`
      included.
- [ ] Check service-worker interception of the worker's sync XHR in Chrome,
      Firefox and Safari. Believed to work in Chrome; not verified.

**Cost.** 1-2 days. Decides whether 14-16 go ahead.

### 14. One TL2026 tree as static files, an index, and a service-worker endpoint

**Problem.** The tab downloads the 341 MB `texlive-extra` pack in its first
session and still lacks collection-publishers, collection-science and Lato,
which come from the machine's tree or a container unpacked in the guest
(`machineTree()`, `treeFiles()`, `containerFiles()`, `fontPackageFiles()`,
the log-retry rounds).

- [ ] `spikes/tex/texmf-files.mjs`: unpack the APKs and the containers, drop
      docs and sources, write one file per name (content-addressed), and an
      index name -> (path, size, hash) per kpathsea format, in TEXMF
      precedence order. Gitignored beside the image.
- [ ] Endpoint in the service worker: misses answered from the index without
      a request (kpathsea probes hundreds of names, `main.aux.cls` and the
      like); hits from the Cache API, else the app's origin.
- [ ] Route the BusyTeX lane through it; keep the pack as an opt-in offline
      mode.
- [ ] Measure the tree's size (a few GB expected) and a first session's
      download against the pack's 341 MB.
- [ ] Suite: index precedence, miss handling, cache hits re-hashed like
      `objectcache.js`.

**Constraints.** Compile-side only: nothing reaches the branch, so the two
lanes are untouched and machine syncs stay small (the 117.5 MB install
upload never arises). XeTeX's fontconfig still cannot see fetched fonts, so
the `.fontspec` path (`src/tex/opentype.js`) stays. Overlaps item 2: the
WASM lanes would no longer need the machine's tree.

**Cost.** 1-2 weeks.

### 15. Prefetch what the last compile read

- [ ] Compile with `-recorder`; keep each document's `.fls` file list.
- [ ] Next session, fetch those files in parallel and `kpse_remote_register`
      them before the run, so the sync XHR chain runs only for new files --
      the idea of `warm-image.mjs`.
- [ ] Once measured as good, make the pack-less mode the default.

**Cost.** A few days.

### 16. biber in both lanes, LuaLaTeX in the tab

Independent of 14-15.

- [ ] Check biber.wasm's version against the machine's biblatex (the pair
      is strict) before anything else.
- [ ] Wire biber into the BusyTeX lane (`biber: true` for `backend=biber`).
- [ ] Run it for the machine lane too: the machine writes the `.bcf`, the
      page runs biber.wasm and writes the `.bbl` back over 9p. Closes
      "No biber" in Known gaps on both lanes.
- [ ] Route `lualatex` to the `luahbtex_bibtex8` driver.

**Cost.** A few days each.

### 17. One driver for every engine

**Problem.** `src/tex/compile.js`'s chain -- passes, tool output digests
(`runTools()`), the stop on unresolved references, xref, preamble formats --
runs only on the machine; BusyTeX's pipeline has its own rerun logic, so the
tab has no xref (Known gaps).

- [ ] A WASM backend that gives the chain the same run/read/apply over the
      worker's filesystem, one applet call a pass.
- [ ] xref and `runTools()` digests in the tab.
- [ ] Preamble formats dumped by the WASM engine itself (a native `.fmt`
      from the machine is not to be assumed loadable).

**Constraints.** Touches counted suites; run them all.

**Cost.** 2-3 weeks, the largest refactor here.

### 18. Shell escape forwarded to the machine (late)

- [ ] A `register_shell_handler` that hands the command to the v86 guest.
      The handler is synchronous in the worker, so it needs the same
      sync-request bridge as 14 (worker -> service worker -> page -> guest).

### 19. Our own emscripten build of TL2026 (only if needed)

- [ ] Fork texlyre-busytex-build only for changes the binary lacks: async
      file reads (JSPI) in place of sync XHR, more applets, memory limits.
- [ ] CI for the build, redone each TeX Live release; a source offer for
      the GPL binaries (TL source tag + recipe) in NOTICE.

**Cost.** 1-3 weeks to reproduce reliably, then upkeep per release.

**Not pursued:** a new TeX engine (years, no gain), and putting XeLaTeX back
on Tectonic (`\XeTeXglyphname` traps; its bundle is a release of its own).
