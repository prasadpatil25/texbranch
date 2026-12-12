#!/bin/sh
# apk, as the terminal's Shell has it: ahead of /sbin/apk on the shell's
# PATH (app/tex.js, SHELL_TOOLS). The TeX image configures no repository
# (/etc/apk/repositories is a comment: it installs from the disk's files),
# so `apk add python3` was "no such package" until one knew to run
# alpine-repos first. Now the first command that needs Alpine's package
# lists runs alpine-repos itself (the lists, about a minute), and then the
# command; every later one goes straight to the real apk. A package given
# as a file (`apk add ./x.apk`) needs no repository and is left alone, and
# so is `apk del`, `apk info` and the rest, which read only what is installed.

REAL=/sbin/apk
[ -x "$REAL" ] || REAL=/usr/sbin/apk

configured() {
  grep -q -v -e '^#' -e '^[[:space:]]*$' /etc/apk/repositories 2>/dev/null
}

# The applet is the first word that is not an option: `apk -U add x` and
# `apk --no-cache add x` are an add too, and keyed on $1 they went straight
# to the real apk, with no repository and no word to the page. An option
# that takes a value (`-X <repository>`, `--root <dir>`) takes the next
# word with it; `--opt=value` is one word. Every word after the applet that
# is not an option is a package, which for an add may be a file.
applet= skip= files_only=1
for arg in "$@"; do
  if [ -n "$skip" ]; then skip=; continue; fi
  case "$arg" in
    -X|--repository|-p|--root|--arch|--cache-dir|--keys-dir|--repositories-file) skip=1; continue ;;
    --wait|--progress-fd|--cache-max-age|-t|--virtual) skip=1; continue ;;
    -*) continue ;;
  esac
  if [ -z "$applet" ]; then applet=$arg; continue; fi
  case "$arg" in
    */*|*.apk) ;;
    *) files_only= ;;
  esac
done

needs_lists=
case "$applet" in
  add|update|upgrade|search|fetch|list|policy|dot) needs_lists=1 ;;
esac
# Only files named: nothing to look up.
[ "$applet" = add ] && [ -n "$files_only" ] && needs_lists=

# What changes the disk is told to the page, with the page's own OSC
# (src/ui/screen.js, PAGE_OSC), drawn as nothing; only on a terminal, so
# the Console and a pipe never see it. `installing` as it starts, the
# repositories' setup included: the page says so, asks before the tab is
# left, and holds its idle sync, which otherwise paused apk two quiet
# minutes in and uploaded half an install. And always an end, from the
# EXIT trap, Ctrl+C included (the INT trap makes it an exit the EXIT trap
# sees): `installed` when it worked, which syncs the machine at once -- an
# install is tens of megabytes, a minute or more of upload, and closing
# the tab before it lands loses it -- and `install-ended` when it did not.
case "$applet" in
  add|del|upgrade|fix) changes=1 ;;
esac
if [ -n "$changes" ] && [ -t 1 ]; then
  printf '\033]7701;installing\007'
  trap 'if [ "$?" -eq 0 ]; then printf "\033]7701;installed\007"; else printf "\033]7701;install-ended\007"; fi' EXIT
  trap 'exit 130' INT
fi

if [ -n "$needs_lists" ] && ! configured; then
  echo "apk: this machine installs from its disk's files only; setting up Alpine's repositories first."
  alpine-repos || exit $?
  # alpine-repos ran apk update; asked for that alone, it is done.
  [ "$applet" = update ] && exit 0
  echo
fi
[ -n "$changes" ] || exec "$REAL" "$@"
"$REAL" "$@"
exit "$?"
