#!/bin/bash
# それ以外の失敗（終了 1）。出力は捨てられるべきもの。
. "$(dirname "$0")/_lib.sh"
record_pid leader "$$"
cat > /dev/null
printf 'SHOULD-NOT-SHOW failed\n'
exit 1
