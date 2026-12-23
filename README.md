<img src="app/favicon.svg" width="72" height="72" alt="TeXBranch logo: a backslash with a git branch growing from it">

# TeXBranch

Write LaTeX in the browser, keep every project in your own git repository,
and compile it where it suits you: on GitHub's runners, in the browser tab,
or on a Linux machine that runs inside the tab.

**Open it: <https://prasadpatil25.github.io/texbranch/>**

There is no TeXBranch server and no TeXBranch account. The site is static;
your projects are branches of a repository you own on GitHub, GitLab or
Forgejo; and your sign-in stays in your browser.

## Why it exists

Online LaTeX editors are convenient, but your projects live on their servers,
their history is theirs to keep, and the free plans are tight (Overleaf's free
plan stops a compile after 10 seconds and keeps git sync for paid plans).
Desktop editors keep your files, but need a TeX installation on every
computer you use.

TeXBranch keeps the convenience of the browser and puts the project where a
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
| Compilers | pdfLaTeX, XeLaTeX, LuaLaTeX; BibTeX and biber | pdfLaTeX, XeLaTeX, LuaLaTeX; BibTeX and biber | pdfLaTeX, LaTeX (DVI), and XeLaTeX and LuaLaTeX when installed; BibTeX |
| Packages | All of TeX Live | Most of TeX Live; what is missing is fetched from a TeX Live mirror and unpacked in the page, before the compile or while TeX runs | Most of TeX Live; missing packages installed with `tlmgr` from the same mirror |
| Speed (measured) | First build in a repository about 4 min; then 15-25 s from click to PDF | A small document in 1-2 s; a 38-page thesis in 30-50 s, then 15 s after an edit | Seconds for a small document; minutes a pass for a large one |
| Needs | A GitHub repository; Actions minutes for a private one | About 340 MB downloaded once, then kept by the browser | Nothing beyond the page; it starts when needed |
| Best for | Big documents, everything in TeX Live | Fast edit-compile loops, working from a weak connection | A terminal, installing packages, tools the others lack |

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
- A maths preview: the formula the cursor is in, drawn as you type it, with
  the project's own macros (View > Math preview turns it off).
- *Find in the project* (Ctrl+Shift+F): search every source file, by text,
  whole word or regular expression, and replace in all of them, with an undo.
- *Citation from a DOI* (Insert menu): paste a DOI or an arXiv number, and its
  BibTeX entry is added to the bibliography and cited where the cursor is.
- A Visual mode that shows the source as a document while you edit it:
  headings, emphasis, lists, references and figures drawn in place, the
  markup shown again where the cursor is. The file itself stays plain LaTeX.
- Format document, which re-indents the file or the selection by its
  environments and braces.
- Compiling by itself after you stop typing, switched on when the tab's
  compiles are quick enough for it, until you choose; and *Only the open
  chapter*, which compiles one `\include`d chapter of a long document in the
  tab.
- SyncTeX both ways between the source and the PDF.
- A log view with errors, warnings and box warnings apart, each with the
  lines TeX wrote for it and a hint in plain words: the package a command
  needs, a font TeX Live does not have and what to use instead, or the `{`
  that was never closed.
- *Suggest fix*: an error sent to a language model you choose (Chrome's
  built-in model, Anthropic, OpenAI or another OpenAI-compatible provider,
  or one on your own computer) with your own key. It answers with an
  explanation and an edit you can look at and apply.
- Comments and suggested changes (*Review*): threads anchored to the text
  they quote, replies, and suggestions you accept or reject.
- Sharing: add people to the repository from the editor or the projects
  page, and see whether the repository is private or public.
- A status bar with the branch, sync state, error counts, cursor position,
  where the compile runs and how many times TeX ran and why.
- On a phone-sized screen, one pane at a time (files, editor or PDF), chosen
  from a bar along the bottom.
- History: every version on the branch, with line-by-line differences, and
  restoring an earlier version.
- Cross-document references (`\Sref`, `\Mref`) between documents in one
  project, on every engine.
- Saving that survives a crashed tab. Edits from another tab, device or
  person arrive by themselves within 30 seconds; when both sides changed one
  file, the changes are merged line by line, and you are asked only when the
  same lines changed.
- A projects page with titles, tags, archive, trash, copy and download.
- A terminal into the machine (a real shell at `/project` where vi, less,
  top, prompts and Ctrl+C work, in the page's light or dark theme; the
  line-at-a-time Console is a click away, and `latex-rain` is a small typing
  game), which you can stop again when you are done,
  with Linux programs from Alpine's repositories: `apk add <package>` in
  the Shell, or File > Install a Linux command (the first install fetches
  Alpine's package lists; large packages take minutes in the emulated
  machine, and are saved with the project: uploading starts as soon as the
  install ends, the status bar counts it, and the page asks before you leave
  while it runs; anything else a command writes outside the project, a
  `pip install` or a file in the home folder, is saved with it too, and the
  page asks before you leave until it is), and an internet for it (on by
  default, turned off per project in the settings) that reaches the web
  through the page. HTTP requests go through the browser's own fetch relay;
  HTTPS connections are tunneled through a WebSocket relay (src/net/tunnel.js)
  so the guest's TLS runs end to end with the real server.

## How your projects are stored

Everything is ordinary git in your repository:

| Branch or file | What it holds |
|---|---|
| `<project>` | The project. `project/` holds your source files as plain files; `manifest.json` and `objects/` hold the machine's disk, when the project has used one. |
| `<project>-pdf` | The last GitHub build: the PDF, the log and what the next build reuses. Replaced on each build. |
| `<project>-review` | `review.json`: the project's comments and suggested changes. Never part of the project's files, a `.zip` or a build. |
| `<project>-lease` | Which tab is running the project's machine, so two cannot write it at once. |
| `rrd-projects` | `projects.json`: titles, tags, archive and trash, and each project's engine, compiler and main document. |
| `.github/workflows/tex-compile.yml` | The GitHub build, on your default branch, added once after you agree. |

So `git clone` your repository and `git checkout <project>` gives you the
project's files, ready for any LaTeX installation. Nothing about a project
is lost if TeXBranch goes away.

## Compared with other LaTeX tools

| | **TeXBranch** | **Overleaf** | **Desktop editors** (TeXstudio, VS Code + LaTeX Workshop) | **Browser-only editors** (SwiftLaTeX-style) |
|---|---|---|---|---|
| Where projects live | Your git repository | Overleaf's servers | Your computer | Your browser or a local folder |
| History | Git: every save a commit | Overleaf's history; git sync on paid plans | Whatever you set up | Varies |
| Compiling | GitHub runner, browser (WASM) or in-tab Linux VM | Overleaf's servers; 10 s limit on the free plan | Your local TeX installation | Browser (WASM) |
| Full TeX Live | Yes on GitHub; most of it in the tab and the machine | Yes | If you install it | Rarely |
| Install needed | No | No | Yes, on every computer | No |
| Help with errors | Hints, and *Suggest fix* with a model and key you choose | Hints, and AI help on paid plans | Varies | Varies |
| Real-time co-editing | No; others' edits arrive within 30 s and merge line by line | Yes | No | No |
| Comments and track changes | Comments and suggested changes; no keystroke-level tracking | Yes (some on paid plans) | Through plugins | No |
| Rich-text (visual) editor | Visual mode over the source | Yes | Some | No |
| Account | Your GitHub, GitLab or Forgejo | An Overleaf account | None | None |
| Cost | Free; GitHub Actions minutes for private repositories | Free with limits; paid plans | Free | Free |

**Choose TeXBranch** when you want your LaTeX in git without leaving the
browser, need TeX Live without installing it, or want compiles that are not
cut off after 10 seconds. **Choose Overleaf** when several people edit the same document at
once, or reviewers need every keystroke tracked. **Choose a desktop
editor** when you work offline on one computer with TeX already installed.

## Limits worth knowing

- Several people can work on one project, but not in real time: others'
  edits arrive within 30 seconds, changes to different lines merge, and the
  same lines changed on both sides are offered back to you to choose.
- No engine runs with full shell escape: the tab's engine has none, GitHub's
  and the machine's allow only TeX Live's restricted list, and the machine
  has no Python, so `minted` does not run on it. The tab's first download is
  about 340 MB.
- The tab cannot draw a font that exists only as Metafont, with no Type 1
  version (the `yinit` initials, for one), and its mirror lacks a few
  packages that hold only fonts. Such a document compiles on GitHub.
- The machine's Internet reaches what a web page may read over HTTP (GitHub's
  API and raw files, for example), not package mirrors or `git` over SSH. HTTPS
  goes through a relay (see Privacy and security below), so a site that refuses
  to connect to the relay is out of reach too.
- The machine is an emulated 32-bit PC: fine for small documents, slow for a
  long one (a 38-page thesis takes minutes a pass).
- The GitHub engine needs a GitHub repository, and a private one spends your
  Actions minutes (about 2,000 a month on GitHub's free plan).

## Privacy and security

Your token stays in your browser and is sent only to your git host. *Sign in
with GitHub* passes once through a small relay (a Cloudflare Worker), because
GitHub's sign-in endpoints cannot be called from a page directly: the token
comes back to your page through it, and it keeps nothing. It also holds the
app's client secret, so the page never does. *Sign in with GitHub* reaches all
your repositories. For less, the link under it signs in with the TeXBranch
GitHub App instead: it reaches only the repositories you install it on,
with permission to read and write their contents, run their builds and
write the one build file, and its token renews itself every 8 hours.

*Suggest fix* sends the error, the lines around it and the project's file
names (no other contents) only to the provider you choose, with your key;
TeXBranch runs no model and sees none of it. *Citation from a DOI* sends the
DOI, and nothing else, to doi.org, which passes it to its registry. The key stays in this tab unless
you ask the browser to remember it. Signing out removes the sign-in, that
key and this browser's copies of your projects. A public repository shows
every project, its PDFs and its comments to anyone, and the editor says when
yours is public. `SECURITY.md` has the threat model and what was tested.

The machine's internet is on unless you turn it off for a project (the
editor's settings). A script in a project someone shares with you runs in
your machine and could, with it on, send the project's files elsewhere over
HTTPS: turn it off for projects you do not trust. HTTP leaves
through your browser's own fetch, so a site answers only if it allows a page
to read it. HTTPS goes through a relay (its address is in `tunnel.json` for the
page's hostname: our dev relay beside the app, or a small Cloudflare Worker on
the deployed site): the guest's TLS runs end to end with the real server, so
the relay carries only ciphertext and cannot read or change a request, and the
page checks the small plaintext part -- the server name -- against the same
rule as HTTP (never this computer, never a private network). The site's relay
serves only people signed in with GitHub: the page shows it your GitHub token
first, the relay asks GitHub once who it belongs to and keeps only the answer
(by a hash of the token, for ten minutes), and each account and each address
may open 60 connections a minute. Signed in with GitLab or Forgejo, the
machine has HTTP but not HTTPS on the site.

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
node tools/test-all.mjs                                               # all of them
node tools/smoke-projects.mjs                                         # the pages, in headless Chrome
```

`AGENTS.md` is the working manual: how the parts fit, what must not break,
and how each change is verified.

## The engine behind it

TeXBranch is built on **Repo as Root Disk**, a Linux VM in the browser whose
disk is committed to a git repository, so a machine's state has a version
history and can be rebuilt on any device. Its documentation, including the
measurement harnesses and how to run them, is in
[`docs/repo-as-root-disk.md`](docs/repo-as-root-disk.md)
([Measurements](docs/repo-as-root-disk.md#measurements)).

## Licence

MIT, see `LICENSE`. Third-party material under `vendor/` keeps its own
licences; see `NOTICE`.
