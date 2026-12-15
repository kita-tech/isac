#!/bin/bash
# 成功（終了 0）。合成の状態表示を 1 行出す。
. "$(dirname "$0")/_lib.sh"
record_pid leader "$$"
cat > /dev/null
printf 'ISAC status (synthetic)\n'
exit 0
