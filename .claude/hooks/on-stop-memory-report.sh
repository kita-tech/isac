#!/bin/bash
# on-stop-memory-report.sh - 応答の終わり（Stop）に、記憶の取捨選択の報告（isac-memory-report）があるかを確かめる
#
# on-prompt.sh が記憶の索引を出した発言には「ターンの印」があり、Claude は isac-memory-report で
# 見せた記憶を use・skip・unread に振り分けて報告する。このフックは、その発言の報告の状態を確定する
# （docs/superpowers/specs/2026-12-09-memory-usage-tracking-design.md「3. Stop のフック」）。
#
#   最新の印 | 報告 | <印>.blocked | すること
#   無い     | -    | -            | 何もしない
#   ある     | ある | 無い         | status reported のまま確定
#   ある     | ある | ある         | status を forced に書き換えて確定
#   ある     | 無い | 無い         | <印>.blocked を作り、止める（{"decision":"block","reason":…}）
#   ある     | 無い | ある         | status missing の報告を書いて確定（止めない）
#   stop_hook_active は見ない。止めるかどうかは自分の <印>.blocked だけで決める（ほかのフックが止めた後で stop_hook_active が
#   true でも、自分がまだ止めていなければ 1 回止める。自分が止めた印は、stop_hook_active が false で来ても 2 回は止めない）
#
# 確定 = turns/<印>.done を作り、use・skip の ID を注入の覚え書き（_injected.sh。exclude_ids）に足し、最新の印を消す。
# unread（読まなかった記憶）は覚え書きに足さない（次の発言でまた見せる）。確定したら、報告を Memory Service に送る送信役
# （memory-report-send.sh）を裏で起動する（待たない。isac_report_spawn_send）。
# 確定は _memory_report.sh の isac_report_finalize が行う（Stop が来なかった発言のうち報告のあるものを、次の発言の始めに確定する on-prompt.sh と共通）。
#
# 失敗してもセッションを止めない: 状態が読めない・書けない・セッション ID が危険なら、何もせず 0 で終わる。
# 止めるのは <印>.blocked が書けたときだけ（書けないまま止めると、止め続けてしまうため）。

[ "${ISAC_AUTO_SUMMARY_WORKER:-}" = "1" ] && exit 0

set -e

INPUT=$(cat 2>/dev/null || echo "")
[ -n "${INPUT}" ] || exit 0

ISAC_GLOBAL_DIR="${ISAC_GLOBAL_DIR:-$HOME/.isac}"
_ISAC_HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# 共通関数（プロジェクトにリンクがまだ無いときは ~/.isac/hooks から読む）。_memory_report.sh が無ければ何もしない
if [ -f "${_ISAC_HOOK_DIR}/_memory_report.sh" ]; then
    source "${_ISAC_HOOK_DIR}/_memory_report.sh"
elif [ -f "${ISAC_GLOBAL_DIR}/hooks/_memory_report.sh" ]; then
    source "${ISAC_GLOBAL_DIR}/hooks/_memory_report.sh"
else
    exit 0
fi
if [ -f "${_ISAC_HOOK_DIR}/_injected.sh" ]; then
    source "${_ISAC_HOOK_DIR}/_injected.sh"
elif [ -f "${ISAC_GLOBAL_DIR}/hooks/_injected.sh" ]; then
    source "${ISAC_GLOBAL_DIR}/hooks/_injected.sh"
else
    isac_injected_add() { return 0; }
fi

SESSION_ID=$(printf '%s\n' "${INPUT}" | jq -r '.session_id // ""' 2>/dev/null || echo "")
[[ "${SESSION_ID}" =~ ${_ISAC_REPORT_ID_RE} ]] || exit 0

TURN=$(isac_report_latest "${SESSION_ID}" 2>/dev/null) || exit 0
TURNS_DIR="$(isac_report_dir)/turns"

# 見せた ID の記録が無い（消えた・読めない）印、すでに確定した印では検査しない
IDS=$(isac_report_turn_ids "${TURN}" 2>/dev/null) || IDS=""
if [ -z "${IDS}" ] || [ -e "${TURNS_DIR}/${TURN}.done" ]; then
    isac_report_clear_latest "${SESSION_ID}" || true
    exit 0
fi

# 報告がある・自分が一度止めた印（<印>.blocked）なら、もう止めずに確定する
# （報告があれば reported のまま、止めた後の報告なら forced、報告が無ければ missing。isac_report_finalize）
if { REPORT=$(isac_report_read "${TURN}" 2>/dev/null) && [ -n "${REPORT}" ]; } \
    || [ -e "${TURNS_DIR}/${TURN}.blocked" ]; then
    isac_report_finalize "${SESSION_ID}" "${TURN}" || true
    isac_report_spawn_send || true
    exit 0
fi

# 1 回だけ止める。.blocked が書けたときだけ止める
( umask 077; : > "${TURNS_DIR}/${TURN}.blocked" ) 2>/dev/null || exit 0

ID_LIST=$(printf '%s\n' "${IDS}" | paste -sd ' ' - 2>/dev/null) || ID_LIST=""
REASON="記憶の取捨選択の報告がありません（印 ${TURN}）。この発言で見せた記憶の索引の ID: ${ID_LIST}。
それぞれを use（使った）・skip（読んだが使わなかった）・unread（読まなかった）のどれか 1 つに入れて、次のように呼んでから終えてください:
isac-memory-report --turn ${TURN} use <ID>… skip <ID>… unread <ID>…"
jq -n -c --arg r "${REASON}" '{decision: "block", reason: $r}' 2>/dev/null || true
exit 0
