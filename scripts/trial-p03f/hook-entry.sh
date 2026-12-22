#!/bin/bash
set -eu
unset CDPATH
dir=$(cd -- "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
home="$dir/home"
global="$home/.isac"
project="$dir/project"
trial_path="$global/bin:$home/.local/bin:$dir/tools:/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin"
url=$(<"$dir/url")
[[ "$url" =~ ^http://127\.0\.0\.1:([1-9][0-9]{0,4})$ ]] && (( BASH_REMATCH[1] <= 65535 )) || exit 1
[ -d "$project/.git" ] && [ ! -L "$project/.git" ] || exit 1
for tool in isac isac-curl isac-memory-url isac-memory-report; do
    [ -x "$home/.local/bin/$tool" ] || exit 1
done
[ "$home/.local/bin/isac" -ef "$global/bin/isac" ] || exit 1
clean=(/usr/bin/env -i HOME="$home" ISAC_GLOBAL_DIR="$global" ISAC_LOCAL_BIN_DIR="$home/.local/bin"
    CLAUDE_PROJECT_DIR="$project" PATH="$trial_path" TMPDIR="$dir/tmp" LANG="${LANG:-C}" TERM="${TERM:-dumb}"
    MEMORY_SERVICE_URL="$url" ISAC_SKIP_UPDATE_CHECK=1 ISAC_SKIP_BACKUP=1 ISAC_AUTO_SUMMARY=0
    ISAC_V1_TURN_CLI=1 ISAC_CONTEXT_MODE=index ISAC_RUNTIME="${ISAC_RUNTIME:-v1}")
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
    [ "$#" = 1 ] || exit 2
    case "$1" in
        on-session-start.sh|on-prompt.sh|on-stop-memory-report.sh|post-edit.sh)
            if [ -n "${ISAC_V1_TRIAL_PROFILE:-}" ]; then clean+=(ISAC_V1_TRIAL_PROFILE="$ISAC_V1_TRIAL_PROFILE"); fi
            cd "$project"
            if [ "$1" != on-session-start.sh ] && [ -f "$dir/observe.jsonl" ] && [ ! -L "$dir/observe.jsonl" ]; then
                exec "${clean[@]}" "$dir/tools/python3" -I -S -B "$dir/observe.py" "$global/hooks/$1"
            fi
            exec "${clean[@]}" "$global/hooks/$1" ;;
        *) exit 2 ;;
    esac
fi
