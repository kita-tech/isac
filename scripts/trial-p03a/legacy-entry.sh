#!/bin/bash
# 3A の実機試験の、旧コマンドの前に置く試験専用の薄い入口。setup.sh が WORKDIR/bin/<旧コマンドの名前> にコピーし（リンクではない）、
# @…@ を埋める。
#
# 起動されると、固定した repo の旧コマンド（setup.sh が絶対パスで書く）に引数・標準入出力をそのまま渡して、その終了値で終わる。
# 終わったら obs/launch.jsonl に {case, attempt, cmd, args_match, exit, t} を 1 行足す（引数の値は残さず、組で決めた引数と
# 同じかの真偽だけ。t は起動した時刻、t_end は終わった時刻（ナノ秒）。summarize.py が起動を、それを起こした PreToolUse と組に
# し、旧 find の要求がその起動の間に来たかを見るのに使う）。
# set -e は使わない（旧コマンドの終了値を受け取ってから記録するため）。

WORKDIR='@WORKDIR@'
REPO_BIN='@REPO_BIN@'
PYTHON='@PYTHON@'

name="$(basename "$0")"
t0="$("${PYTHON}" -c 'import time; print(time.time_ns())' 2>/dev/null || true)"
"${REPO_BIN}/${name}" "$@"
rc=$?
t1="$("${PYTHON}" -c 'import time; print(time.time_ns())' 2>/dev/null || true)"
"${PYTHON}" -c '
import json, sys
workdir, name, rc, t0, t1, args = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4], sys.argv[5], sys.argv[6:]
try:
    cur = json.load(open(workdir + "/obs/current", encoding="utf-8"))
except Exception:
    cur = {}
try:
    expect = json.load(open(workdir + "/run/current.json", encoding="utf-8"))["expect"]["argv"].get(name)
except Exception:
    expect = None
rec = {"case": cur.get("case"), "attempt": cur.get("attempt"), "cmd": name,
       "args_match": expect is not None and expect == args, "exit": rc}
if t0.isdigit():
    rec["t"] = int(t0)
if t1.isdigit():
    rec["t_end"] = int(t1)
with open(workdir + "/obs/launch.jsonl", "a", encoding="utf-8") as f:
    f.write(json.dumps(rec, ensure_ascii=False) + "\n")
' "${WORKDIR}" "${name}" "${rc}" "${t0}" "${t1}" "$@" 2>/dev/null || true
exit "${rc}"
