#!/bin/bash
# memory-report-send.sh - 記憶の報告（選んだ場面・合った記憶・use/skip/unread）を Memory Service に送る
#
# on-stop-memory-report.sh と on-session-start.sh が、裏で起動する（_memory_report.sh の isac_report_spawn_send）。
# 引数なし・出力なし・いつも 0 で終わる。手元の状態（_memory_report.sh の turns/）を読み、POST /usage/report で送る
# （docs/superpowers/specs/2026-12-10-memory-usage-stage2-design.md「2. 送信役」）。
#
# 場面で引く発言（matched がある）は、記憶を出さなかった発言も送る（missing の数を数えるため）。
# 送る発言: 未送信（<印>.sent も <印>.rejected も無い）で、確定済み（<印>.done）か、24 時間たっても確定しなかったもの。
#   新しい順に 1 回 20 件まで。見せたときの接続先（memory_url）が今と違う発言は送らない。
# 状態は毎回ファイルから決める: 報告なし → interrupted、reported で <印>.blocked あり → forced、ほかは報告の status。
# 結果: accepted → <印>.sent、rejected → <印>.rejected を作り、古い版が書いた理由の控え（<印>.reasons.json）を消して、もう送らない。
#   422 なら 1 件ずつ送り直し、断られた発言だけを rejected にする。ほかの失敗では何も変えず、次の機会に送り直す。
# 同じ発言を 2 回送ってもサーバーは増やさないので、同時に 2 つ動いてもよい。
# set -e は使わない（CLAUDE.md の Bash の決まりの例外）: 1 つの発言・1 回の送信に失敗しても続け、いつも 0 で終わるため。
# macOS の bash 3.2 でも動くように、連想配列・mapfile・${var,,} は使わない。

[ "${ISAC_AUTO_SUMMARY_WORKER:-}" = "1" ] && exit 0
[ "${ISAC_SKIP_USAGE_SEND:-}" = "1" ] && exit 0

ISAC_GLOBAL_DIR="${ISAC_GLOBAL_DIR:-$HOME/.isac}"
TURNS_DIR="${ISAC_GLOBAL_DIR}/state/memory-report/turns"
[ -d "${TURNS_DIR}" ] || exit 0

_ISAC_HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "${_ISAC_HOOK_DIR}/_memory.sh" ]; then
    source "${_ISAC_HOOK_DIR}/_memory.sh"
elif [ -f "${ISAC_GLOBAL_DIR}/hooks/_memory.sh" ]; then
    source "${ISAC_GLOBAL_DIR}/hooks/_memory.sh"
else
    isac_curl() { curl "$@"; }
fi

MEMORY_URL="${MEMORY_SERVICE_URL:-http://localhost:8100}"
if [ -z "${MEMORY_SERVICE_URL:-}" ] && [ -f "${ISAC_GLOBAL_DIR}/config.yaml" ]; then
    CONFIGURED_URL=$(grep -E "^memory_service_url:" "${ISAC_GLOBAL_DIR}/config.yaml" 2>/dev/null | sed 's/memory_service_url:[[:space:]]*//' | sed 's/[[:space:]]\{1,\}#.*$//; s/[[:space:]]*$//' | tr -d '"' || true)
    [ -n "${CONFIGURED_URL}" ] && MEMORY_URL="${CONFIGURED_URL}"
fi

# 1 発言の JSON を 1 行で出す（送れない発言は何も出さない）。$1: 印
# 新しい形の印（場面で引く発言。matched がある）は、items に use・skip だけ（100 件まで）、matched（500 件まで）と scenes を送る。
# 古い形の印は、見せた ID すべてを items に入れて送る（理由は付けない）
turn_json() {
    local base="${TURNS_DIR}/$1" report="${TURNS_DIR}/$1.report.json" blocked=false
    # 無い・壊れているファイルは、無いものとして扱う
    jq -e 'type == "object"' "${report}" > /dev/null 2>&1 || report=/dev/null
    [ -e "${base}.blocked" ] && blocked=true
    # 件数を切るのは API の上限（1 発言に記憶 100 件、matched 500 件）に合わせるため
    jq -c --arg turn "$1" --arg url "${MEMORY_URL}" --argjson blocked "${blocked}" \
        --slurpfile report "${report}" '
        ($report[0] // {}) as $r
        | def has_id($k; $id): ($r[$k] // []) | index($id) != null;
        def outcome($id): if has_id("use"; $id) then "used"
            elif has_id("skip"; $id) then "skipped" elif has_id("unread"; $id) then "unread" else null end;
        select((.memory_url // $url) == $url)
        | (.matched | type) as $find
        | {turn: $turn, session_id, project_id, shown_at: .created_at,
           status: (if $r.status == null then "interrupted" elif $r.status == "reported" and $blocked then "forced" else $r.status end)}
          + (if $find == "object" then
               {items: [(.ids // [])[] | . as $id | outcome($id) as $o | select($o == "used" or $o == "skipped") | {memory_id: $id, outcome: $o}][:100],
                matched: [.matched | to_entries[:500][] | {memory_id: .key, scenes: .value}],
                scenes: ((.scenes // []) | map(strings))}
             else
               {items: [.ids[:100][] | . as $id | {memory_id: $id, outcome: outcome($id)}]}
             end)
        | select($find == "object" or (.items | length) > 0)' "${base}.json" 2>/dev/null
}

# 標準入力の発言（1 行に 1 件）を送る。応答の状態コードを CODE、本文を RESPONSE に入れる
post_turns() {
    local out
    # jq にも curl にも本文を引数で渡さない（長いと引数の長さの上限を超える）
    out=$(jq -s -c '{turns: .}' 2>/dev/null | isac_curl -s --connect-timeout 2 --max-time 20 -X POST "${MEMORY_URL}/usage/report" \
        -H "Content-Type: application/json" --data-binary @- -w '\n%{http_code}' 2>/dev/null)
    CODE="${out##*$'\n'}"
    RESPONSE="${out%$'\n'*}"
}

# 送り終えた印を付ける。$1: 印、$2: sent か rejected
mark_turn() {
    ( umask 077; : > "${TURNS_DIR}/$1.$2" ) 2>/dev/null && rm -f "${TURNS_DIR}/$1.reasons.json" 2>/dev/null
}

# 応答の results のとおりに印を付ける（RESPONSE を読む。送った発言（SENT）のものだけ）
mark_results() {
    local turn result
    printf '%s\n' "${RESPONSE}" | jq -r '.results[]? | "\(.turn) \(.result)"' 2>/dev/null | while read -r turn result; do
        case " ${SENT} " in *" ${turn} "*) ;; *) continue ;; esac
        case "${result}" in
            accepted) mark_turn "${turn}" sent ;;
            rejected) mark_turn "${turn}" rejected ;;
        esac
    done
}

# 24 時間より前に見せた発言（確定していなくても送る）
OLD=" $(find "${TURNS_DIR}" -type f -name '????????.json' -mmin +1440 2>/dev/null | sed 's|.*/||; s|\.json$||' | tr '\n' ' ') "

BATCH=""
SENT=""
COUNT=0
# shellcheck disable=SC2045  # 名前は印の形のものだけを使う
for NAME in $(ls -t "${TURNS_DIR}" 2>/dev/null | grep -E '^[0-9a-f]{8}\.json$'); do
    TURN="${NAME%.json}"
    if [ -e "${TURNS_DIR}/${TURN}.sent" ] || [ -e "${TURNS_DIR}/${TURN}.rejected" ]; then continue; fi
    if [ ! -e "${TURNS_DIR}/${TURN}.done" ]; then
        case "${OLD}" in *" ${TURN} "*) ;; *) continue ;; esac
    fi
    LINE=$(turn_json "${TURN}")
    [ -n "${LINE}" ] || continue
    if [ ! -e "${TURNS_DIR}/${TURN}.done" ]; then
        # 送った後で報告が書き換わらないように、先に確定する（確定できなければ送らない）。確定の前に報告が書かれていたかもしれないので読み直す
        ( umask 077; : > "${TURNS_DIR}/${TURN}.done" ) 2>/dev/null || continue
        LINE=$(turn_json "${TURN}")
        [ -n "${LINE}" ] || continue
    fi
    BATCH="${BATCH}${LINE}"$'\n'
    SENT="${SENT:+${SENT} }${TURN}"
    COUNT=$((COUNT + 1))
    [ "${COUNT}" -ge 20 ] && break
done
[ "${COUNT}" -gt 0 ] || exit 0

post_turns <<< "${BATCH}"
if [ "${CODE}" = "200" ]; then
    mark_results
elif [ "${CODE}" = "422" ]; then
    # 1 件の崩れで全部が詰まらないように、1 件ずつ送り直す
    while IFS= read -r LINE; do
        [ -n "${LINE}" ] || continue
        post_turns <<< "${LINE}"
        if [ "${CODE}" = "200" ]; then
            mark_results
        elif [ "${CODE}" = "422" ]; then
            mark_turn "$(printf '%s\n' "${LINE}" | jq -r '.turn')" rejected
        else
            break
        fi
    done <<< "${BATCH}"
fi
exit 0
