Security
========

What this is, in one line: a browser page that runs a Linux machine, holds a
token that can write to a git repository, and serves pages the machine produced
to other tabs. Every risk below falls out of that sentence.

This is a research artifact, not a hosted service. It has no users but the person
running it, no multi-tenancy, and no server to compromise. That narrows the
problem considerably, and it is why several things below are accepted rather than
fixed.


What is worth protecting
------------------------

**The token.** It can write to a git repository. Everything else here is
recoverable; a leaked token is not.

**The repository.** Its history is the machine. An attacker who can commit can
replace a machine with one of their choosing, and anyone who restores from that
ref boots it.

**The rest of the browser.** The token lives in a page. Whatever else that
browser profile holds -- other origins, other sessions -- is not this project's
to put at risk.


Who could go after them
-----------------------

**A site running in a machine.** The strongest adversary here, because it is
code the machine's owner did not write, executing in a browser that holds a
token. It is the reason for the origin split.

**A program inside a machine.** It can reach the control plane on the tab's
address and ask the tab to sync or publish. Accepted; see below.

**Another origin in the same browser.** Cannot read this one's storage, which is
the browser's guarantee rather than ours, and is what the origin split leans on.

**Somebody with a published URL.** Gets whatever the machine serves and nothing
else. There is no server behind it to attack.


Boundaries that exist, and what was measured
--------------------------------------------

**A machine's pages are served from an origin that is not the app's.** Measured:
with a token in the app's storage, a page on the machine origin reads
`Object.keys(localStorage)` as `[]`, reads the token as `null`, and a fetch back
to the app's origin is blocked.

**Where a second origin cannot be had, guest content is sandboxed instead.** The
CSP `sandbox` directive puts it in an opaque origin: `localStorage` raises a
SecurityError. It costs the page its own assets, because an opaque-origin
document is not controlled by a service worker, so a machine there serves one
self-contained document. The worker chooses, says which it chose, and the
fallback is not silent.

**The token is not written to disk unless the user asks.** The machine app
(`app/index.html`) and the classic TeX page (`app/tex.html`) remember only the
repository name and the host kind between visits; the token lives in memory for
as long as the tab does. The projects page (`app/projects.html`) hands the token
to the editor it opens (`app/editor.html`) through the tab's `sessionStorage`,
never through the URL, so it ends with the tab. Its "Keep me signed in on this
browser" box, off unless ticked and saying what it does beside it, stores the
token in `localStorage` instead, on the disk of that browser's profile, until
Sign out removes it. That is a choice for a computer only its user reaches; the
storage is the app origin's, which the machine origin cannot read (above).

**The static site's GitHub sign-in passes through a relay.** On a static
host the projects page signs in with GitHub through a Cloudflare Worker
(`tools/signin-worker/`), because GitHub's sign-in endpoints answer no
CORS: the device flow (a code to type), or, when `signin.json` says `web`,
the web flow (GitHub's own sign-in page, then back to the site with a
code). The access token passes through the Worker on its way to the page,
so the Worker is trusted like the app: it keeps, logs and reads nothing,
relays only those endpoints and the flows' own fields, only for this app's
client id, and gives its answers CORS headers only for the origins it is
configured with, so no other page can read one. The web flow's exchange
needs the OAuth App's client secret (GitHub requires it even with PKCE):
it is a Worker secret (`wrangler secret put CLIENT_SECRET`), in no file
and never sent to a page. The Worker exchanges a code only with a PKCE
verifier and only for a return address on an allowed origin, so a code
seen on its way back (in a log, a history entry) is useless without the
verifier its own tab kept; the page takes the code off the address at
once, and refuses an answer whose `state` is not the one its tab sent.
**With a GitHub App** (`app` in `signin.json`, offered as a link under the
button, which signs in through the OAuth App)
the token reaches only the repositories the user installed the app on,
with its four permissions (Contents, Actions and Workflows write, Metadata
read), and expires after 8 hours; a refresh token (6 months) renews it
through the relay, which holds the app's secret (`APP_CLIENT_SECRET`) and
renews each client's tokens with that client's own secret (the OAuth App's
too, which has opted into expiring tokens). A renewal retires the refresh token it
spends, so a leaked token goes stale; the page renews under one Web Lock
for the site's tabs, so two tabs never spend the same one. The refresh
token is stored where the token is (this tab, or the browser with "Keep me
signed in"), so it is as exposed as the token was before, and lives
longer. **The OAuth App**, the button's default: its token asks for `repo`
and `workflow` and reaches every repository the user can, which is what an
OAuth App is; a user who wants less uses the GitHub App's link or a
fine-grained token. Where the relay is comes only from `signin.json`,
a committed file keyed by hostname, never from a URL.

**An asset host is trusted like the app.** A static deployment fetches the
large files under `spikes/tex/` from the host `assets.json` names
(`src/tex/assets.js`). BusyTeX's scripts from there run in the app origin's
workers, and the image becomes the machine's disk, so whoever controls that
host controls what the app runs, as whoever controls the app's own files
does. That is why the base comes only from `assets.json`, a file in the
repository, keyed by the page's hostname: there is no URL parameter for it,
because a link carrying one would be a way to run someone's code beside the
token. Pin a base to one build and serve it over HTTPS.

**A GitHub build runs in the user's own repository.** The GitHub engine
(`src/tex/actions.js`) compiles on GitHub Actions with a workflow the page
writes to the repository's default branch, and only after the user says yes:
writing it is a commit, and the builds spend the repository's minutes. The
document goes nowhere new: the runner reads the branch the project already
lives on, and its PDF goes back to the same repository (`<branch>-pdf`). The
workflow takes the branch, main document and compiler as inputs and hands
them to its scripts as environment variables, never as expressions spliced
into a script, so a branch name cannot be run as shell; it checks each
before use. TeX runs with no network and as the runner's user, so a
document's shell escape or `latexmkrc` reaches its own checkout and the
runner's throwaway disk. The workflow's token can write the repository's
contents (it pushes the build's ref), as any workflow given
`contents: write` can; nothing in the job runs code from outside the
repository but the texlive/texlive image and GitHub's own actions.

**The control plane is reachable only from the guest.** It listens on the tab's
address on an emulated link with two hosts on it. Nothing outside the browser can
route to it.

**A machine has no way out unless one is opened.** The guest's only route is to
the tab. It cannot resolve a name, reach a mirror, or call an API, which means
nothing running in a machine can send anything anywhere. That is a property of
the design rather than a policy, and it holds until somebody starts a gateway.

**One writer at a time.** A lease on `<branch>-lease`, arbitrated by
fast-forward-only reference updates where the host has them. Advisory where it
does not, and it says which.


Found in this pass, and fixed
-----------------------------

**Reflected cross-site scripting in the example CGI.** `dynamic-site.js` echoed
the query string into HTML unescaped. It ran on the machine's own origin rather
than the app's, which is a smaller blast radius and not a defence -- and that
file is the one somebody copies when they write their own. Everything derived
from a request is now encoded on the way out, by busybox rather than by a hand
-written sed. Verified: `<script>alert(1)</script>` comes back as
`&#60;script&#62;alert&#40;1&#41;&#60;&#47;script&#62;`.

**The bridge would relay to anyone.** `machine-origin.html` fell back to
`postMessage(..., "*")` when given no parent origin, and accepted messages from
any origin in that case. An embedder could have received a machine's responses.
It now refuses to relay at all without an explicit parent origin.

**The binary a machine executes was never checked.** The page fetches a busybox
over the network and hands it to a machine to run. Its checksum was committed and
recorded in NOTICE, and nothing compared them. It is verified before the transfer
now, and a mismatch refuses rather than warns.


The gateway, which trades that away on purpose
----------------------------------------------

`src/net/gateway.js` is a door in the wall above: the guest speaks plain HTTP to
a proxy on the tab's address, and the tab satisfies each request with `fetch()`.
It exists because a machine with no way out cannot install anything, call
anything, or fetch its own source.

**It is off unless asked for, and it refuses to start with an empty allowlist**
-- a gateway that admits nothing is what not starting one already does, so an
empty list is a mistake rather than a configuration. `serveMachine` takes
`allowOutbound: ["api.github.com"]` and nothing else opens it.

What it deliberately cannot do. It will not answer `CONNECT`: tunnelling TLS
would mean terminating the guest's TLS in the tab and reading everything inside,
which is a man in the middle however well meant. And it can only reach hosts that
permit cross-origin reads, because the tab's `fetch` obeys the browser. Measured
from a page on localhost: `api.github.com`, `raw.githubusercontent.com`,
`registry.npmjs.org` and `httpbin.org` answer; `dl-cdn.alpinelinux.org` and
`example.com` do not. A package mirror is out of reach either way, which is why
this project vendors what a guest needs.

Every request through it is announced to the page that opened it, with the host,
the path, the status and the byte count. **Turning it on means a machine can
exfiltrate to the hosts you named.** That is the trade, stated rather than
buried: a machine that can fetch is a machine that can send.

The bridge, which is a development tool
---------------------------------------

`tools/bridge.mjs` lets curl and anything else outside the browser call a
machine, by listening on a port while the tab connects out to it. By default it
binds `127.0.0.1` and `::1` and nothing else, so it is reachable from that
computer and not from a network.

While it runs, **anything that can reach it can reach whatever the guest is
serving** -- on loopback that means another user account, another program, a
browser extension with local access. That is the same trust anyone extends to a
development server, and it is why this lives in `tools/` rather than in `app/`,
is started by hand, and stops when you stop it.

`--host 0.0.0.0` moves that boundary, so the boundary is replaced rather than
removed: **off loopback the bridge will not start without a token**, and given
none it generates one and prints it rather than coming up open. Every request
carries it, as `Authorization: Bearer` or `?token=`; the `/_bridge/*` endpoints
need it too, or a stranger could poll for pending requests and answer them
before the tab did. It is compared with `timingSafeEqual`, since `===` on a
secret leaks its prefix to anyone patient enough to measure.

What the token is not is a permission system. It is one secret for the whole
machine: whoever holds it can request anything the guest serves and run any CGI
in it, and it travels in the URL when it is on the query string, so it lands in
proxy logs and browser history. It is the difference between exposed and
exposed-to-anyone, not between exposed and safe.

**Signing in to GitHub through it.** Started with `--github-client-id`, the
bridge will run GitHub's device flow, which a browser cannot: GitHub's token
endpoints send no CORS headers, and a guest inherits that wall because its only
route out is the tab's own `fetch`. A device flow carries **no client secret**,
so nothing new is stored and nothing new can leak from the bridge at rest. What
does change is that a process which can reach loopback can now ask for a
sign-in. It cannot complete one: only the person at github.com can authorise a
code. What it could do is race for the result, so the handle is sixteen random
bytes and the token is handed out exactly once and forgotten in the same breath
-- a second poll on the same handle gets nothing. The token never reaches the
bridge's log, which prints the status and not the answer. It is held in the
page, in memory, exactly where a pasted one is held, and the flag is off unless
given. `python serve.py --bridge` starts one for you and stops it again, and is
a flag rather than the default so that "started by hand" stays true.

None of this reaches a deployed page, and that was measured rather than assumed:
a page on the real static host cannot open a connection to loopback at all, so a
bridge on a reader's machine is not something a published page can quietly talk
to. Answering the private-network preflight, which the bridge does, does not
change it. That is the browser's boundary rather than this project's, and it is
one worth having.

The public case adds a third party. A tunnel (`cloudflared tunnel --url
http://localhost:9000`) gives a public HTTPS URL without opening a port on the
router, and in exchange **the tunnel operator terminates the TLS and sees every
request and response in clear**. The address is unauthenticated and guessable in
the sense that anything that learns it -- a referrer header, a paste, a crawler
following a link -- can reach the bridge, which is the whole reason the token is
mandatory there. A quick tunnel's URL is new each time it starts and dies with
the process; nothing outlives the tab that answers it.

Accepted, deliberately
----------------------

**Any process in the guest can sync and publish.** The control plane has no
notion of which program is asking, and giving it one would mean inventing an
authentication scheme between a shell and the page hosting it. On a single-user
machine that is the right trade: a program that can run in your VM can already
write to your disk, and the disk is what gets committed. What limits the damage
is the token, which is why the site lane can take a repository -- and should take
a token -- of its own.

**The token is typed into a page that may be served publicly.** Deployed on a
static host, the page holding the token came from the internet. That is the same
trust anyone places in a web application, and the mitigations are the ordinary
ones: a fine-grained token, one repository, the shortest expiry the workflow
tolerates. Rotation is the only revocation this design offers, which the engine's
documentation (`docs/repo-as-root-disk.md`, once the README) has always said.

**Machines in one browser profile are not isolated from each other.** They share
an origin per host arrangement, and a service worker that will serve whichever
machine a tab is hosting. Two machines belonging to the same person is the
assumed case.

**The guest executes third-party binaries.** A kernel and a busybox, both
recorded in NOTICE with their licences and their provenance. They are not
audited; they are pinned and checksummed.


Out of scope
------------

Denial of service against a machine by the person running it. Side channels
between the guest and the host page. The security of the git host itself.
Anything about `serve.py`, which binds to the loopback address and exists to
serve files on one developer's machine.


Reporting
---------

This is a research artifact with one user. If that changes, this section needs a
real address in it.
