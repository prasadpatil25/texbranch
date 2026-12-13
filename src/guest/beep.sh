#!/bin/sh
# beep, as the terminal's Shell has it: ahead of any other beep on the
# Shell's PATH (app/tex.js, SHELL_TOOLS). The machine has no speaker to
# drive: v86's kernel is built without the PC speaker's input driver, so a
# real beep's KIOCSOUND reaches nothing and is silent. This one tells the
# page each tone with the page's own OSC (src/ui/screen.js, PAGE_OSC),
# `ESC ] 7701 ; beep <hz> <ms> BEL`, and the page plays it (src/ui/beep.js);
# then it waits the tone's length and the delay, as a speaker's beep would,
# so `beep; beep` and a script's tunes keep their time. Only on a terminal:
# the Console is not one, and a pipe would carry the sequence to a file.
#
# beep [-f HZ] [-l MS] [-d MS] [-D MS] [-r N] [-n ...]
#   -f frequency (440), -l length (200), -r repetitions (1), -d delay between
#   repetitions, -D delay after each one, the last too, -n a new tone after
#   this one, from the defaults again (as beep and busybox's applet start
#   it). The options and defaults are the beep program's; busybox's applet
#   has -f -l -d -r -n too.

out=
if [ -t 1 ]; then out=1; elif [ -t 2 ]; then out=2; fi
if [ -z "$out" ]; then
  echo "beep: the machine has no speaker; the terminal's Shell plays beeps in the page" >&2
  exit 1
fi

say() { printf '\033]7701;beep %s %s\007' "$1" "$2" >&"$out"; }

# Milliseconds of sleep: busybox's sleep takes a fraction.
wait_ms() {
  [ "$1" -gt 0 ] || return 0
  sleep "$(($1 / 1000)).$(printf '%03d' $(($1 % 1000)))"
}

# A tone cut short must stop sounding, as the speaker would once beep let go.
trap 'say 0 0; exit 130' INT
trap 'say 0 0; exit 143' TERM

# A whole number into $value, its leading zeros dropped: the shell's
# arithmetic reads 0300 as octal (192) and refuses 08, where the page reads
# the same digits as decimal.
number() {
  case "$2" in
    ''|*[!0-9]*) echo "beep: $1 needs a whole number, not '$2'" >&2; exit 1 ;;
  esac
  value=$2
  while :; do
    case "$value" in 0?*) value=${value#0} ;; *) break ;; esac
  done
}

defaults() { freq=440 len=200 delay=100 after=0 reps=1; }
defaults

play() {
  i=0
  while [ "$i" -lt "$reps" ]; do
    say "$freq" "$len"
    wait_ms "$len"
    i=$((i + 1))
    if [ "$after" -gt 0 ]; then wait_ms "$after"
    elif [ "$i" -lt "$reps" ]; then wait_ms "$delay"
    fi
  done
}

while [ $# -gt 0 ]; do
  case "$1" in
    -f|-l|-d|-D|-r)
      [ $# -ge 2 ] || { echo "beep: $1 needs a value" >&2; exit 1; }
      number "$1" "${2%%.*}"
      case "$1" in
        -f) freq=$value ;; -l) len=$value ;; -d) delay=$value after=0 ;;
        -D) after=$value ;; -r) reps=$value ;;
      esac
      shift 2 ;;
    -f?*|-l?*|-d?*|-D?*|-r?*)
      # The value joined to its flag (-f750): taken apart, read as above.
      value=${1#??} flag=${1%"${1#??}"}
      shift
      set -- "$flag" "$value" "$@" ;;
    -n|--new) play; defaults; shift ;;
    -h|--help)
      echo "usage: beep [-f HZ] [-l MS] [-d MS] [-D MS] [-r N] [-n ...]"
      exit 0 ;;
    *) echo "beep: unknown option '$1'" >&2; exit 1 ;;
  esac
done
play
