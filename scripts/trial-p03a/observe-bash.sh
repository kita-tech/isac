#!/bin/bash
# 3A の実機試験の、観測だけをする PreToolUse の Hook（matcher は Bash）。setup.sh が試験プロジェクトの
# .claude/trial/observe-bash.sh にコピーし、@…@ を埋める。ISAC の登録の比較には含めない。
#
# tool_input.command が組のコマンド（run/current.json の command）と完全に同じか（exact / differs）と、
# 形（heredoc / pipe / args / other）だけを obs/bash.jsonl に足す。コマンドの文字列は残さない。
# isac-trial-probe の呼び出しは {case, attempt, probe: true} として別に数える。
# 許可・拒否の判断は返さない（何も出さず、いつも終了 0）。
set -e

WORKDIR='@WORKDIR@'
PYTHON='@PYTHON@'

"${PYTHON}" -c '
import json, re, sys
workdir = sys.argv[1]
try:
    cur = json.load(open(workdir + "/obs/current", encoding="utf-8"))
except Exception:
    cur = {}
try:
    expected = json.load(open(workdir + "/run/current.json", encoding="utf-8")).get("command")
except Exception:
    expected = None
try:
    data = json.loads(sys.stdin.read())
    cmd = data["tool_input"]["command"]
    if not isinstance(cmd, str):
        raise ValueError
except Exception:
    cmd = None
rec = {"case": cur.get("case"), "attempt": cur.get("attempt")}
if cmd is not None and re.match(r"^\s*(\S*/)?isac-trial-probe(\s|$)", cmd):
    rec["probe"] = True
else:
    if cmd is None:
        form = "other"
    elif "<<" in cmd:
        form = "heredoc"
    elif re.search(r"(?<!\|)\|(?!\|)", cmd):
        form = "pipe"
    elif re.match(r"^\s*(\S*/)?(isac|isac-memory-report|isac-curl|isac-memory-url)(\s|$)", cmd):
        form = "args"
    else:
        form = "other"
    rec.update({"match": "exact" if cmd is not None and cmd == expected else "differs", "form": form})
with open(workdir + "/obs/bash.jsonl", "a", encoding="utf-8") as f:
    f.write(json.dumps(rec, ensure_ascii=False) + "\n")
' "${WORKDIR}" > /dev/null 2>&1 || true
exit 0
