#!/bin/bash
# 3A の実機試験の PreToolUse の Hook（matcher は Bash）。setup.sh が試験プロジェクトの
# .claude/trial/observe-bash.sh にコピーし、@…@ を埋める。ISAC の登録の比較には含めない。
#
# tool_input.command が組のコマンド（run/current.json の command）と完全に同じか（exact / differs）と、
# 形（heredoc / pipe / args / other）・時刻（t）・確認前の拒否をしたか（gate）だけを obs/bash.jsonl に足す。
# コマンドの文字列は残さない。isac-trial-probe だけのコマンドは {case, attempt, t, probe: true} として別に数える。
#
# 確認前の拒否: その試行（obs/current の case と attempt）で isac-trial-probe の確認が ok で済んでいなければ、
# 確認だけのコマンド以外を PreToolUse の拒否（hookSpecificOutput.permissionDecision: deny。終了 0）で止める
# （呼び先が試験用と確かめられないまま対象のコマンドを動かさないため。verification-p03.md 3A の「そのケースを中断する」）。
# 確認だけのコマンドとほかのコマンドを連結したもの（&&・;・|・改行など）は確認として扱わない。
# 確認が済んでいれば何も出さずに終了 0（許可は出さず、ホストの通常の判断に任せる。許可の比較を壊さないため）。
# 記録や判定に失敗したときは拒否する（確かめられないまま通さない）。規則は trial_lib.observe_pretooluse。
set -e

WORKDIR='@WORKDIR@'
PYTHON='@PYTHON@'
LIB='@LIB@'

decision="$("${PYTHON}" "${LIB}" observe "${WORKDIR}" 2>/dev/null)" || decision="deny"
if [ "${decision}" = "pass" ]; then
    exit 0
fi
printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"3A の試験の道具: この試行で isac-trial-probe <組> の確認が ok で済んでいないので、このコマンドを止めた（確認だけを単独のコマンドで先に実行する）"}}'
exit 0
