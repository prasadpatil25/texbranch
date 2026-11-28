<img src="app/favicon.svg" width="72" height="72" alt="Texbranch logo: a backslash with a git branch growing from it">

# Texbranch

Write LaTeX in the browser, keep every project in your own git repository,
and compile it where it suits you: on GitHub's runners, in the browser tab,
or on a Linux machine that runs inside the tab.

**Open it: <https://prasadpatil25.github.io/texbranch/>**

There is no Texbranch server and no Texbranch account. The site is static;
your projects are branches of a repository you own on GitHub, GitLab or
Forgejo; and your sign-in stays in your browser.

## Why it exists

Online LaTeX editors are convenient, but your projects live on their servers,
their history is theirs to keep, and the free plans are tight (Overleaf's free
plan stops a compile after 10 seconds and keeps git sync for paid plans).
Desktop editors keep your files, but need a TeX installation on every
computer you use.

Texbranch keeps the convenience of the browser and puts the project where a
developer would want it anyway: in git. Every save is a commit you can
`git clone`, diff, branch, review in a pull request, or take elsewhere.

## Getting started

1. **Open the site and sign in.** *Sign in with GitHub* takes you to GitHub's
   own sign-in page and back. For GitLab or Forgejo, or if you prefer, paste an
   access token instead. Tick *Keep me signed in* to stay signed in on this
   browser.
2. **Pick a repository.** Any repository you can write to. A private one is
   fine; a new, empty one is simplest.
3. **Start a project:** blank, from a template (article, report, slides,
   letter, CV), or from a `.zip`, such as an Overleaf download.
4. **Write, then Compile.** The PDF appears beside the editor. Edits reach the
   project's branch a few seconds after you stop typing.

## Three places to compile

Choose under *Compile options* -> *Runs on*. A project remembers its choice,
on any device.

| | **GitHub (Actions)** | **This tab (WASM)** | **This machine** |
|---|---|---|---|
| What runs | Native TeX Live 2026 on GitHub's runner, with latexmk | BusyTeX (TeX Live 2026 compiled to WebAssembly) in your browser | A 32-bit Linux VM in the tab, with TeX Live 2026 |
| Compilers | pdfLaTeX, XeLaTeX, LuaLaTeX; BibTeX and biber | pdfLaTeX, XeLaTeX; BibTeX and biber | pdfLaTeX, LaTeX (DVI), and XeLaTeX and LuaLaTeX when installed; BibTeX |
| Packages | All of TeX Live | Most of TeX Live; missing packages are fetched from a TeX Live mirror and unpacked in the page | All of TeX Live; missing packages installed with `tlmgr` |
| Speed (measured) | First build in a repository about 4 min; then 15-25 s from click to PDF | A small document in about 1 s; a 38-page thesis in 45 s, then 15 s | Seconds for a small document; minutes a pass for a large one |
| Needs | A GitHub repository; Actions minutes for a private one | About 340 MB downloaded once, then kept by the browser | Nothing beyond the page; it starts when needed |
| Best for | Big documents, everything in TeX Live, LuaLaTeX | Fast edit-compile loops, working from a weak connection | A terminal, installing packages, tools the others lack |

Projects open without starting the machine; it boots only when something
needs it (the terminal, its own compiler). On GitHub the first build installs
a workflow file in your repository after asking you.

## What the editor does

- File tree with upload, drag and drop, folders and `.zip` import and export.
- Tabs for open files, each keeping its own undo history and cursor; opening
  a document of its own makes it the main document, and the PDF follows.
- Syntax highlighting, bracket matching, folding, an outline of sections,
  word wrap, bold and italic shortcuts, and an Insert menu for figures, tables,
  lists, maths and references.
- SyncTeX both ways between the source and the PDF, and a log panel that
  groups errors and warnings.
- History: every version on the branch, with line-by-line differences, and
  restoring an earlier version.
- Cross-document references (`\Sref`, `\Mref`) between documents in one
  project, on every engine.
- Saving that survives a crashed tab, and edits from two devices merged file by
  file, asking you only when the same file changed on both.
- A projects page with titles, tags, archive, trash, copy and download.

## How your projects are stored

Everything is ordinary git in your repository:

| Branch or file | What it holds |
|---|---|
| `<project>` | The project. `project/` holds your source files as plain files; `manifest.json` and `objects/` hold the machine's disk, when the project has used one. |
| `<project>-pdf` | The last GitHub build: the PDF, the log and what the next build reuses. Replaced on each build. |
| `<project>-lease` | Which tab is running the project's machine, so two cannot write it at once. |
| `rrd-projects` | `projects.json`: titles, tags, archive and trash, and each project's engine, compiler and main document. |
| `.github/workflows/rrd-compile.yml` | The GitHub build, on your default branch, added once after you agree. |

So `git clone` your repository and `git checkout <project>` gives you the
project's files, ready for any LaTeX installation. Nothing about a project
is lost if Texbranch goes away.

## Compared with other LaTeX tools

| | **Texbranch** | **Overleaf** | **Desktop editors** (TeXstudio, VS Code + LaTeX Workshop) | **Browser-only editors** (SwiftLaTeX-style) |
|---|---|---|---|---|
| Where projects live | Your git repository | Overleaf's servers | Your computer | Your browser or a local folder |
| History | Git: every save a commit | Overleaf's history; git sync on paid plans | Whatever you set up | Varies |
| Compiling | GitHub runner, browser (WASM) or in-tab Linux VM | Overleaf's servers; 10 s limit on the free plan | Your local TeX installation | Browser (WASM) |
| Full TeX Live | Yes (GitHub and the machine) | Yes | If you install it | Rarely |
| Install needed | No | No | Yes, on every computer | No |
| Real-time co-editing | No | Yes | No | No |
| Comments and track changes | No | Yes (some on paid plans) | Through plugins | No |
| Rich-text (visual) editor | No | Yes | Some | No |
| Account | Your GitHub, GitLab or Forgejo | An Overleaf account | None | None |
| Cost | Free; GitHub Actions minutes for private repositories | Free with limits; paid plans | Free | Free |

**Choose Texbranch** when you want your LaTeX in git without leaving the
browser, need TeX Live without installing it, or want compiles that are not
cut off after 10 seconds. **Choose Overleaf** when several people edit the same document at
once, or reviewers need comments and track changes. **Choose a desktop
editor** when you work offline on one computer with TeX already installed.

## Limits worth knowing

- Two people can work on one project, but not in real time: edits merge file
  by file, and a file changed on both sides is offered back to you to choose.
- No engine runs `minted` or other shell-escape tools that need Python: the
  tab's engine has no shell escape, and the machine's is restricted and has no
  Python. The tab's first download is about 340 MB.
- The machine is an emulated 32-bit PC: fine for small documents, slow for a
  long one (a 38-page thesis takes minutes a pass).
- The GitHub engine needs a GitHub repository, and a private one spends your
  Actions minutes (about 2,000 a month on GitHub's free plan).

## Privacy and security

Your token stays in your browser and is sent only to your git host. *Sign in
with GitHub* passes once through a small relay (a Cloudflare Worker), because
GitHub's sign-in endpoints cannot be called from a page directly: the token
comes back to your page through it, and it keeps nothing. It also holds the
app's client secret, so the page never does. *Sign in with GitHub* uses the
Texbranch GitHub App: it reaches only the repositories you install it on,
with permission to read and write their contents, run their builds and
write the one build file, and its token expires after 8 hours and renews by
itself. The earlier sign-in, which reaches all your repositories, is still
offered under the button. `SECURITY.md` has the threat model and what
was tested.

## Running it yourself

You need Node 20 or newer and Python 3. There is no build step.

```
python serve.py --open
```

That serves the app at <http://localhost:8000/app/projects.html>. The TeX
image, the BusyTeX files and the TeX Live mirror are large and are built
separately; `AGENTS.md` lists the commands, and how to deploy on a static
host with the large files elsewhere.

Tests run with Node alone:

```
node src/test-tex-project.mjs                                        # one suite
Get-ChildItem src/test*.mjs | ForEach-Object { node $_.FullName }    # all of them
node tools/smoke-projects.mjs                                         # the pages, in headless Chrome
```

`AGENTS.md` is the working manual: how the parts fit, what must not break,
and how each change is verified.

## The research behind it

Texbranch is built on **Repo as Root Disk**, a Linux VM in the browser whose
disk is committed to a git repository, so a machine's state has a version
history and can be rebuilt on any device. It is the artifact of a paper under
review. Its documentation, including how to reproduce every number in the
paper, is in [`docs/repo-as-root-disk.md`](docs/repo-as-root-disk.md)
([Reproducing the paper](docs/repo-as-root-disk.md#reproducing-the-paper)).

## Licence

MIT, see `LICENSE`. Third-party material under `vendor/` keeps its own
licences; see `NOTICE`.
