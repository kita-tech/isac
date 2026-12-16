# 状態表示の子の試験用の受け口の共通部分（合成の出力だけ）。作業場所は試験が渡す一時の HOME。
# 自分（と孫）の PID・PGID を "$HOME/pids" に 1 行ずつ書く（試験が戻った後の確認と片付けに使う）。
pgid_of() { ps -o pgid= -p "$1" | tr -d ' '; }
record_pid() { printf '%s %s %s\n' "$1" "$2" "$(pgid_of "$2")" >> "$HOME/pids"; }
param() { if [ -f "$HOME/$1" ]; then cat "$HOME/$1"; else printf '%s' "$2"; fi; }
