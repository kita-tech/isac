#!/bin/bash
# 受け口の取り決め（決めること 6）を照らす。引数は status だけ、標準入力の 1 行が "$HOME/expected" と同じ、
# 環境に GIT_TERMINAL_PROMPT=0 があり ISAC_MEMORY_API_KEY・MEMORY_SERVICE_URL が無い。違えば終了 4。
. "$(dirname "$0")/_lib.sh"
record_pid leader "$$"
env > "$HOME/env"
printf '%s\n' "$@" > "$HOME/argv"
IFS= read -r line || true
printf '%s' "$line" > "$HOME/stdin"
[ "$#" -eq 1 ] && [ "$1" = "status" ] || exit 4
[ "${GIT_TERMINAL_PROMPT-unset}" = "0" ] || exit 4
[ "${ISAC_MEMORY_API_KEY-unset}" = "unset" ] || exit 4
[ "${MEMORY_SERVICE_URL-unset}" = "unset" ] || exit 4
[ "$line" = "$(cat "$HOME/expected")" ] || exit 4
printf 'CONTRACT-OK\n'
exit 0
