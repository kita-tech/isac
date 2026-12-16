#!/bin/bash
# 先頭が TERM を無視して動き続ける。
. "$(dirname "$0")/_lib.sh"
trap '' TERM
record_pid leader "$$"
cat > /dev/null
printf 'SHOULD-NOT-SHOW term-ignore\n'
while :; do sleep 0.05; done
