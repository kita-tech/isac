#!/bin/bash
# on-stop-memory-report.sh - 応答の終わり（Stop）に、記憶の取捨選択の報告（isac-memory-report）があるかを確かめる
#
# on-prompt.sh が案内を出した発言には「ターンの印」があり、Claude は isac-memory-report find で記憶の見出しを出し、
# isac-memory-report で use・skip・unread に振り分けて報告する。このフックは、その発言の報告の状態を確定する
# （docs/superpowers/specs/2026-12-09-memory-usage-tracking-design.md「3. Stop のフック」・2026-12-11-memory-scene-selection-design.md「4. フック」）。
# 止めるときは、find を呼んでいなければ find の、呼んでいれば報告の呼び方を出す（場面で引く前の版が出した印は、索引の ID を出す）。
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
# unread（読まなかった記憶）は覚え書きに足さない（古い形の印の索引では、次の発言でまた見せる。find では、見出しをこの会話で
# 2 回出さないので（_memory_report.sh の isac_seen_*）、また出るのは圧縮・クリアの後だけ）。確定したら、報告を Memory Service に送る送信役
# （memory-report-send.sh）を裏で起動する（待たない。isac_report_spawn_send）。
# 確定は _memory_report.sh の isac_report_finalize が行う（Stop が来なかった発言のうち報告のあるものを、次の発言の始めに確定する on-prompt.sh と共通）。
#
# 失敗してもセッションを止めない: 状態が読めない・書けない・セッション ID が危険なら、何もせず 0 で終わる。
# 止めるのは <印>.blocked が書けたときだけ（書けないまま止めると、止め続けてしまうため）。

[ "${ISAC_AUTO_SUMMARY_WORKER:-}" = "1" ] && exit 0

set -e

INPUT=$(cat 2>/dev/null || echo "")
ISAC_GLOBAL_DIR="${ISAC_GLOBAL_DIR:-$HOME/.isac}"
_isac_event=Stop
# >>> isac-route
ISAC_ENTRY_ROUTE_FORMAT=1
# 末尾の / があると -L がリンク先を調べる。読み込み前に起点自身を確かめる。
while [ "$ISAC_GLOBAL_DIR" != / ] && [[ "$ISAC_GLOBAL_DIR" = */ ]]; do
    ISAC_GLOBAL_DIR=${ISAC_GLOBAL_DIR%/}
done
[ ! -L "$ISAC_GLOBAL_DIR" ] && [ ! -L "$ISAC_GLOBAL_DIR/hooks" ] || exit 0
_isac_lib="$ISAC_GLOBAL_DIR/hooks/_runtime_route.sh"
if [ -f "$_isac_lib" ] && [ ! -L "$_isac_lib" ] && [ -r "$_isac_lib" ] &&
    source "$_isac_lib" >/dev/null 2>&1 && declare -F isac_route_dispatch >/dev/null; then
    # 関数に直接 2> を付けると、Bash が退避した stderr が裏の子にも残る。
    if (exec 2>/dev/null && isac_route_dispatch "$_isac_event" "$INPUT"); then exit 0; fi
else
    # 未導入を確かめられる旧経路だけ続行する。検索不能やリンク切れを欠落と見なさない。
    _isac_absent() {
        local path=$1
        [ ! -e "$path" ] && [ ! -L "$path" ] || return 1
        while [ "$path" != / ]; do
            path=${path%/*}
            path=${path:-/}
            # 信頼起点より上は HOME などの有効なリンクを許す。
            if [ "$path" = "$ISAC_GLOBAL_DIR" ] || [[ "$path" = "$ISAC_GLOBAL_DIR/"* ]]; then
                [ ! -L "$path" ] || return 1
            elif [ -L "$path" ] && [ ! -d "$path" ]; then
                return 1
            fi
            if [ -e "$path" ]; then [ -d "$path" ] && [ -x "$path" ] || return 1; fi
        done
    }
    if [ "${ISAC_RUNTIME:-legacy}" != legacy ] || [[ "$ISAC_GLOBAL_DIR" != /* ]] ||
        ! _isac_absent "$ISAC_GLOBAL_DIR/runtime" ||
        ! _isac_absent "$ISAC_GLOBAL_DIR/state/runtime/v1-control" ||
        ! _isac_absent "$ISAC_GLOBAL_DIR/state/runtime/routes"; then
        (source "$ISAC_GLOBAL_DIR/hooks/_log.sh" && isac_log route ROUTE_LIB_UNAVAILABLE) >/dev/null 2>&1 || :
        exit 0
    fi
fi
# <<< isac-route

[ -n "${INPUT}" ] || exit 0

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

# 見せた ID の記録が無い（消えた・読めない）印、すでに確定した印では検査しない。場面で引く印は、find の前なら見せた ID が空でも検査する
# （isac_report_is_find は、古い _memory_report.sh には無い。そのときは今までどおり ID が空なら検査しない）
IS_FIND=0
if isac_report_is_find "${TURN}" 2>/dev/null; then IS_FIND=1; fi
IDS=$(isac_report_turn_ids "${TURN}" 2>/dev/null) || { IDS=""; IS_FIND=0; }
if { [ -z "${IDS}" ] && [ "${IS_FIND}" = 0 ]; } || [ -e "${TURNS_DIR}/${TURN}.done" ]; then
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

if [ "${IS_FIND}" = 0 ]; then
    ID_LIST=$(printf '%s\n' "${IDS}" | paste -sd ' ' - 2>/dev/null) || ID_LIST=""
    REASON="記憶の取捨選択の報告がありません（印 ${TURN}）。この発言で見せた記憶の索引の ID: ${ID_LIST}。
それぞれを use（使った）・skip（読んだが使わなかった）・unread（読まなかった）のどれか 1 つに入れて、次のように呼んでから終えてください:
isac-memory-report --turn ${TURN} use <ID>… skip <ID>… unread <ID>…"
elif isac_report_found "${TURN}"; then
    REASON="出した記憶の見出しのうち、どれを読んだかの報告がありません（印 ${TURN}）。次のように呼んでから終えてください:
isac-memory-report --turn ${TURN} use <ID>… skip <ID>… unread rest
（use=全文を読んで使った・skip=全文を読んだが使わなかった・unread rest=残りは見出しだけで外した。読んだ記憶が無ければ unread rest だけ）"
else
    REASON="この発言では、記憶の見出しをまだ出していません（印 ${TURN}）。この発言の作業の場面を選んで次のように呼び、出た見出しのうちどれを読んだかを報告してから終えてください:
$(isac_report_find_usage "${TURN}")"
fi
jq -n -c --arg r "${REASON}" '{decision: "block", reason: $r}' 2>/dev/null || true
exit 0
