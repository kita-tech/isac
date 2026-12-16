#!/bin/bash
# 大量の出力（"$HOME/size" バイト。既定 1 MiB）か、"$HOME/nul" があれば NUL を含む短い出力を出して終了 0。
. "$(dirname "$0")/_lib.sh"
record_pid leader "$$"
cat > /dev/null
if [ -f "$HOME/nul" ]; then
  printf 'ISAC status\000hidden\n'
else
  head -c "$(param size 1048576)" /dev/zero | tr '\000' 'a'
fi
exit 0
