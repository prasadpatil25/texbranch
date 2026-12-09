#!/bin/sh
# latex-rain: LaTeX commands fall down the terminal; type each one before it
# lands. Three misses and the game is over. Esc or Ctrl+C quits.
#
# Busybox ash alone (the machine's shell): no arrays, so the falling words are
# slots w1..w4, x1..x4, y1..y4 through eval; one key read a tenth of a second
# (`read -n1 -t`) is the clock. The page writes this file into the tmpfs over
# the chroot's /run when the terminal's shell starts (app/tex.js), so it never
# reaches the disk or the branch.

WORDS='\alpha \beta \gamma \delta \pi \sum \int \frac \sqrt \cdot \ldots \infty
\item \emph \cite \ref \label \hline \left \right \textbf \textit \section
\caption \centering \mathbb \partial \vspace \newline \footnote \begin \end
\usepackage \includegraphics \tableofcontents \documentclass \bibliography
\subsection \maketitle \underbrace \overline \mathrm \nabla \forall \exists'
SLOTS=4
BEST_FILE=/run/rrd-bin/.latex-rain-best

# Numbered variables, not "$@": inside a function the positional
# parameters are the function's own.
set -f
NWORDS=0
for w in $WORDS; do NWORDS=$((NWORDS + 1)); eval "word_$NWORDS=\$w"; done

size=$(stty size 2>/dev/null)
ROWS=${size%% *}
COLS=${size##* }
case "$ROWS" in ''|*[!0-9]*) ROWS=24 ;; esac
case "$COLS" in ''|*[!0-9]*) COLS=80 ;; esac
if [ "$ROWS" -lt 8 ] || [ "$COLS" -lt 40 ]; then
  echo "latex-rain needs a terminal of at least 40x8 (this one is ${COLS}x${ROWS}): drag the panel's top edge up to make room."
  exit 1
fi
FLOOR=$((ROWS - 2))
# Ticks (tenths of a second) a word takes to fall one row: about ten seconds
# from top to floor at the start whatever the height, three at the fastest,
# so a short panel is as playable as a tall one.
FALL=$((FLOOR - 2))
SLOWEST=$((100 / FALL)); [ $SLOWEST -lt 2 ] && SLOWEST=2
FASTEST=$(((30 + FALL - 1) / FALL))

ESC=$(printf '\033')
CR=$(printf '\r')
BS=$(printf '\177')
BS2=$(printf '\010')

saved=$(stty -g 2>/dev/null)
finish() {
  printf '\033[0m\033[?25h\033[?1049l'
  [ -n "$saved" ] && stty "$saved" 2>/dev/null
}
trap 'finish; exit 130' INT TERM
stty -echo -icanon -icrnl 2>/dev/null
printf '\033[?1049h\033[?25l\033[2J'

at() { printf '\033[%d;%dH' "$1" "$2"; }

pick() {
  eval "word=\$word_$((RANDOM % NWORDS + 1))"
}

spawn() {
  pick
  len=${#word}
  eval "w$1=\$word; y$1=2; x$1=$((RANDOM % (COLS - len - 1) + 1))"
}

draw_word() { # slot, colour
  eval "at \$y$1 \$x$1; printf '\033[%sm%s\033[0m' $2 \"\$w$1\""
}

erase_word() {
  eval "ew=\$w$1; ey=\$y$1; ex=\$x$1"
  at "$ey" "$ex"
  printf "%${#ew}s" ''
}

status() {
  at 1 1
  printf '\033[7m latex-rain   score %-5d  misses %d/3   Esc quits \033[0m\033[K' "$score" "$misses"
  at "$ROWS" 1
  printf '\033[1m> %s\033[0m\033[K' "$typed"
}

best=0
[ -r "$BEST_FILE" ] && read -r best < "$BEST_FILE"
case "$best" in ''|*[!0-9]*) best=0 ;; esac

score=0; misses=0; typed=''; tick=0; caught=0; speed=$SLOWEST
i=1; while [ $i -le $SLOTS ]; do eval "w$i=''"; i=$((i + 1)); done
spawn 1
status

while [ $misses -lt 3 ]; do
  key=''
  IFS= read -rsn1 -t 0.1 key
  case "$key" in
    '') ;;
    "$ESC") break ;;
    "$CR") typed='' ;;
    "$BS"|"$BS2") typed=${typed%?} ;;
    *) typed=$typed$key ;;
  esac
  if [ -n "$key" ]; then
    i=1
    while [ $i -le $SLOTS ]; do
      eval "w=\$w$i"
      if [ -n "$w" ] && [ "$w" = "$typed" ]; then
        erase_word $i
        eval "w$i=''"
        score=$((score + ${#w}))
        caught=$((caught + 1))
        typed=''
        [ $((caught % 5)) -eq 0 ] && [ $speed -gt $FASTEST ] && speed=$((speed - 1))
        break
      fi
      i=$((i + 1))
    done
    status
  fi

  tick=$((tick + 1))
  [ $((tick % speed)) -ne 0 ] && continue
  live=0
  i=1
  while [ $i -le $SLOTS ]; do
    eval "w=\$w$i; y=\$y$i"
    if [ -n "$w" ]; then
      erase_word $i
      y=$((y + 1))
      if [ $y -ge $FLOOR ]; then
        eval "w$i=''"
        misses=$((misses + 1))
        status
      else
        eval "y$i=$y"
        if [ $y -ge $((FLOOR - 3)) ]; then draw_word $i 31; else draw_word $i 36; fi
        live=$((live + 1))
      fi
    fi
    i=$((i + 1))
  done
  # A new word now and then, more of them as the game goes on.
  if [ $live -eq 0 ] || [ $((RANDOM % (speed + 2))) -eq 0 ]; then
    i=1
    while [ $i -le $SLOTS ]; do
      eval "w=\$w$i"
      if [ -z "$w" ]; then spawn $i; draw_word $i 36; break; fi
      i=$((i + 1))
    done
  fi
done

[ $score -gt $best ] && { best=$score; echo "$best" > "$BEST_FILE" 2>/dev/null; }
printf '\033[2J'
at $((ROWS / 2 - 1)) $((COLS / 2 - 12)); printf '\033[1mgame over\033[0m'
at $((ROWS / 2)) $((COLS / 2 - 12)); printf 'score %d   best %d' "$score" "$best"
at $((ROWS / 2 + 2)) $((COLS / 2 - 12)); printf 'press any key'
while IFS= read -rsn1 -t 0.1 key; do :; done
IFS= read -rsn1 key
finish
echo "latex-rain: score $score, best $best"
