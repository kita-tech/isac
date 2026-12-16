#!/bin/bash
# 先頭はすぐ終わり、TERM を無視する孫が標準出力を開いたまま残る。
# "$HOME/term_ok" があれば、孫は TERM で終わる（標準出力は開いたまま）。
. "$(dirname "$0")/_lib.sh"
record_pid leader "$$"
cat > /dev/null
if [ -f "$HOME/term_ok" ]; then
  bash -c 'while :; do sleep 0.05; done' &
else
  bash -c 'trap "" TERM; while :; do sleep 0.05; done' &
fi
record_pid grandchild "$!"
printf 'SHOULD-NOT-SHOW open-grandchild\n'
exit 0
