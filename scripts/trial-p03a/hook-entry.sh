#!/bin/bash
# 3A の実機試験の Hook の入口（雛形）。setup.sh が試験プロジェクトの .claude/hooks/<元の名前> にコピーし、@…@ を埋める。
#
# 標準入力を読み、obs/hooks.jsonl に {case, attempt, event, has_permission_mode, permission_mode, keys} を 1 行足す
# （入力の値は残さない。permission_mode は既知の値だけ、ほかは other。keys はキー名だけ）。
# そのあと、Hook を実行するときだけ HOME と CLAUDE_CONFIG_DIR を空の試験用の場所に、PATH を試験用の bin とツールの場所に替えて、
# repo の同じ名前の Hook に同じ引数と同じ標準入力（バイト列のまま）を渡し、その終了値で終わる。
set -e

WORKDIR='@WORKDIR@'
HOOK_DIR='@HOOK_DIR@'
TOOL_PATH='@TOOL_PATH@'
PYTHON='@PYTHON@'

name="$(basename "$0")"
tmp="$(mktemp "${WORKDIR}/run/hook-stdin.XXXXXX")"
cat > "${tmp}"
# 記録に失敗しても Hook は止めない
"${PYTHON}" -c '
import json, sys
workdir, path = sys.argv[1], sys.argv[2]
modes = ("default", "acceptEdits", "auto", "plan", "bypassPermissions")
try:
    cur = json.load(open(workdir + "/obs/current", encoding="utf-8"))
except Exception:
    cur = {}
try:
    data = json.loads(open(path, encoding="utf-8").read())
except Exception:
    data = None
rec = {"case": cur.get("case"), "attempt": cur.get("attempt")}
if isinstance(data, dict):
    ev = data.get("hook_event_name")
    has = "permission_mode" in data
    pm = data.get("permission_mode")
    rec.update({"event": ev if isinstance(ev, str) and ev.isascii() and len(ev) <= 64 else None,
                "has_permission_mode": has,
                "permission_mode": (pm if pm in modes else "other") if has else None,
                "keys": sorted(str(k) for k in data)})
else:
    rec.update({"event": None, "has_permission_mode": False, "permission_mode": None, "keys": None})
with open(workdir + "/obs/hooks.jsonl", "a", encoding="utf-8") as f:
    f.write(json.dumps(rec, ensure_ascii=False) + "\n")
' "${WORKDIR}" "${tmp}" 2>/dev/null || true

# 標準入力を開いたままファイルを消してから、呼び先に替わる（終了値はそのまま）
exec 3< "${tmp}"
rm -f "${tmp}"
exec env -u ISAC_MEMORY_API_KEY HOME="${WORKDIR}/hook-home" CLAUDE_CONFIG_DIR="${WORKDIR}/hook-home/.claude" \
    PATH="${WORKDIR}/bin${TOOL_PATH:+:${TOOL_PATH}}:/usr/bin:/bin" \
    "${HOOK_DIR}/${name}" "$@" <&3 3<&-
