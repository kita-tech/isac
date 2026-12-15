#!/bin/bash
# 先頭は出力を書いて終わり、標準入出力を閉じた孫が動き続ける（同じプロセスグループ）。
# "$HOME/ignore_term" があれば孫は TERM を無視する。"$HOME/leader_sleep" があれば先頭はその秒数だけ待ってから終わる。
# 先頭が待ちを終えて終わる直前に "$HOME/leader_done" を作る（TERM の前に先頭が終わっていたことの印。
# 時刻は書かない: WSL2 ではプロセスの間で時計が数百 ms ずれることがあり、試験の時計と比べられない）。
. "$(dirname "$0")/_lib.sh"
record_pid leader "$$"
cat > /dev/null
if [ -f "$HOME/ignore_term" ]; then
  bash -c 'trap "" TERM; while :; do sleep 0.05; done' </dev/null >/dev/null 2>&1 &
else
  bash -c 'while :; do sleep 0.05; done' </dev/null >/dev/null 2>&1 &
fi
record_pid grandchild "$!"
printf 'ISAC status (synthetic, closed grandchild)\n'
sleep "$(param leader_sleep 0)"
: > "$HOME/leader_done"
exit 0
