#!/bin/bash
# 認証の失敗（終了 3）。出力は捨てられるべきもの。
. "$(dirname "$0")/_lib.sh"
record_pid leader "$$"
cat > /dev/null
printf 'SHOULD-NOT-SHOW auth\n'
exit 3
