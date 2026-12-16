#!/bin/bash
# 入口だけ・ソースだけが無い（終了 2）。出力は捨てられるべきもの。
. "$(dirname "$0")/_lib.sh"
record_pid leader "$$"
cat > /dev/null
printf 'SHOULD-NOT-SHOW source-missing\n'
exit 2
