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

needs_lists=
case "$1" in
  add|update|upgrade|search|fetch|list|policy|dot) needs_lists=1 ;;
esac
if [ -n "$needs_lists" ] && [ "$1" = add ]; then
  # Only files named: nothing to look up.
  files_only=1
  shift
  for arg in "$@"; do
    case "$arg" in
      -*) ;;
      */*|*.apk) ;;
      *) files_only= ;;
    esac
  done
  set -- add "$@"
  [ -n "$files_only" ] && needs_lists=
fi

if [ -n "$needs_lists" ] && ! configured; then
  echo "apk: this machine installs from its disk's files only; setting up Alpine's repositories first."
  alpine-repos || exit $?
  # alpine-repos ran apk update; asked for that alone, it is done.
  [ "$1" = update ] && exit 0
  echo
fi
case "$1" in
  add|del|upgrade|fix) changes=1 ;;
  *) exec "$REAL" "$@" ;;
esac
# What changed the disk is told to the page, which syncs the machine at
# once instead of after two idle minutes: an install is tens of megabytes,
# a minute or more of upload, and closing the tab before it lands loses it.
# The page's own OSC (src/ui/screen.js, PAGE_OSC), drawn as nothing; only
# on a terminal, so the Console and a pipe never see it.
"$REAL" "$@"
rc=$?
if [ -n "$changes" ] && [ "$rc" -eq 0 ] && [ -t 1 ]; then
  printf '\033]7701;installed\007'
fi
exit "$rc"
