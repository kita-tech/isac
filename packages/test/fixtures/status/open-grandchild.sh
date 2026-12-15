#!/bin/bash
# 先頭はすぐ終わり、TERM を無視する孫が標準出力を開いたまま残る。
. "$(dirname "$0")/_lib.sh"
record_pid leader "$$"
cat > /dev/null
bash -c 'trap "" TERM; while :; do sleep 0.05; done' &
record_pid grandchild "$!"
printf 'SHOULD-NOT-SHOW open-grandchild\n'
exit 0
