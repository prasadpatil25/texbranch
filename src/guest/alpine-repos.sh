#!/bin/sh
# alpine-repos: point apk at Alpine's own repositories for this machine's
# release, then fetch their package lists, so `apk add <package>` installs
# from them. The TeX image configures none: it installs from files on the
# disk, and a package the image lacks was "no such package".
#
#   alpine-repos        write the list and run apk update
#   alpine-repos --off  back to the disk's files only
#
# Reaching the mirror needs the machine's internet (on unless turned off in
# the settings): apk fetches over https://, which goes through the page's
# relay with TLS end to end. The Shell's apk (apk.sh) runs this by itself
# the first time a package is asked for. Measured on the machine: apk update 76-86 s, and
# `apk add python3` 7.5 minutes; what it installs is on the disk, so the
# next sync carries it to the branch. Written by the page into the tmpfs
# over the chroot's /run (app/tex.js, SHELL_TOOLS), as latex-rain is.

FILE=/etc/apk/repositories
MIRROR=https://dl-cdn.alpinelinux.org/alpine
OFFLINE='# packages install from files on this disk; no repository is configured'

usage() {
  echo "usage: alpine-repos         use Alpine's repositories for this release, and run apk update"
  echo "       alpine-repos --off   install from the disk's files only, as the machine came"
}

case "$1" in
  '') ;;
  --off)
    echo "$OFFLINE" > "$FILE" || exit 1
    echo "apk installs from this disk's files only again ($FILE)."
    exit 0 ;;
  -h|--help) usage; exit 0 ;;
  *) usage >&2; exit 2 ;;
esac

release=$(cut -d. -f1,2 /etc/alpine-release 2>/dev/null)
case "$release" in
  [0-9]*.[0-9]*) ;;
  *) echo "alpine-repos: this machine's Alpine release is not in /etc/alpine-release" >&2; exit 1 ;;
esac

want="$MIRROR/v$release/main
$MIRROR/v$release/community"
if [ "$(grep -v -e '^#' -e '^[[:space:]]*$' "$FILE" 2>/dev/null)" = "$want" ]; then
  echo "apk already uses Alpine $release's main and community repositories."
else
  printf '%s\n' "$want" > "$FILE" || exit 1
  echo "apk now uses Alpine $release's main and community repositories ($FILE)."
fi

echo "Fetching their package lists (apk update, about a minute)..."
if apk update; then
  echo
  echo "Ready: apk add <package> installs from Alpine $release ($(apk --print-arch 2>/dev/null || echo x86))."
  echo "Packages are listed at https://pkgs.alpinelinux.org (choose v$release and that architecture)."
  echo "A large package takes minutes here, and the next sync uploads it to the branch."
else
  echo
  echo "apk could not reach Alpine's mirror. Turn on the machine's internet (the settings,"
  echo "or the bar above the terminal), then run: apk update"
  exit 1
fi
