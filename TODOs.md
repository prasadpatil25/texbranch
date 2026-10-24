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

**Problem.** Closing the tab before a sync loses the dirty set; AGENTS.md
accepts this "by design". An edit reaches the guest disk after 2 s
(`SAVE_DEBOUNCE_MS`) and the branch after 15 s (`SYNC_DEBOUNCE_MS`); a crash,
a closed laptop lid or a killed tab inside that window loses it.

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
AGENTS.md ("Boot does not rewrite").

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
