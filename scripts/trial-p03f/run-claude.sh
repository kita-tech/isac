#!/bin/bash
set -euo pipefail
umask 077
mode= entry= permission= style= resume=
probe=false
print=false
while [ "$#" -gt 0 ]; do
    case "$1" in
        --mode|--entry|--permission|--style|--resume) [ "$#" -ge 2 ] || exit 2 ;;
    esac
    case "$1" in
        --mode) mode=$2; shift ;;
        --entry) entry=$2; shift ;;
        --permission) permission=$2; shift ;;
        --style) style=$2; shift ;;
        --probe) probe=true ;;
        --resume) resume=$2; [[ "$resume" =~ ^[A-Za-z0-9_-]{1,128}$ ]] || exit 2; shift ;;
        -p) print=true ;;
        *) exit 2 ;;
    esac
    shift
done
[[ "$mode" = acceptEdits || "$mode" = auto ]] || exit 2
[[ "$entry" = path || "$entry" = absolute ]] || exit 2
[[ "$permission" = none || "$permission" = limited ]] || exit 2
[[ "$style" = pipe || "$style" = heredoc ]] || exit 2
source "$(dirname "$0")/hook-entry.sh"
if "$probe"; then
    record="$global/state/runtime/trial-record.json"
    [ ! -e "$record" ] && [ ! -L "$record" ] || exit 1
elif [ -n "${ISAC_V1_TRIAL_PROFILE:-}" ]; then
    clean+=(ISAC_V1_TRIAL_PROFILE="$ISAC_V1_TRIAL_PROFILE")
fi
claude=${ISAC_TRIAL_CLAUDE_BIN:-$(type -P claude)}
[[ "$claude" = /* && -x "$claude" ]] || exit 1
cd "$project"
"${clean[@]}" python3 - "$entry" "$permission" "$style" <<'PY'
import tempfile
import json
import shlex
import sys
from pathlib import Path

root = Path.cwd().parent
events = {"SessionStart": "on-session-start.sh", "UserPromptSubmit": "on-prompt.sh",
          "Stop": "on-stop-memory-report.sh", "PostToolUse": "post-edit.sh"}
hooks = {}
for name, file in events.items():
    command = shlex.join([str(root / "hook-entry.sh"), file])
    group = {"hooks": [{"type": "command", "command": command}]}
    if name == "PostToolUse":
        group["matcher"] = "Edit|Write"
    hooks[name] = [group]
exe = "isac" if sys.argv[1] == "path" else str(root / "home/.isac/bin/isac")
permissions = {}
if sys.argv[2] == "limited":
    if sys.argv[1] == "absolute":
        if any(c in exe for c in "*()?[]\\\r\n"):
            raise SystemExit("unsafe permission path")
        exe = "'" + exe.replace("'", "'\\''") + "'"
    tail = " <<'EOF'\n*\nEOF" if sys.argv[3] == "heredoc" else ""
    permissions["allow"] = [f"Bash({exe} memory --json --session * --agent claude-code{tail})"]
target = Path(".claude/settings.json")
with tempfile.NamedTemporaryFile(dir=target.parent, mode="w", delete=False) as f:
    tmp = Path(f.name)
    try:
        json.dump(dict(hooks=hooks, permissions=permissions), f)
        f.close()
        tmp.replace(target)
    finally:
        tmp.unlink(missing_ok=True)
PY
args=(--setting-sources project --permission-mode "$mode")
if [ -n "$resume" ]; then args+=(--resume "$resume"); fi
if "$probe"; then
    launcher=interactive
    if "$print"; then launcher=-p; fi
    prompt=$("${clean[@]}" node "$dir/seed-turn.mjs" "$entry" "$style" "$mode" "$launcher")
else
    prompt='試行の記憶を調べ、案内に従って報告してください。'
fi
if "$print"; then
    args+=(-p --permission-prompts none)
    if "$probe"; then
        exec "${clean[@]}" python3 "$dir/summarize.py" --probe "$claude" "${args[@]}" \
            --output-format stream-json --verbose <<< "$prompt"
    fi
    exec "${clean[@]}" "$claude" "${args[@]}" <<< "$prompt"
fi
printf '%s\n' "$prompt" >&2
exec "${clean[@]}" "$claude" "${args[@]}"
