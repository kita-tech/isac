#!/bin/bash
# _memory_report.sh - 「見せた記憶のうち、どれを使ったか」の報告の状態を手元のファイルに覚える共通関数（フックとコマンドから source する）
#
# on-prompt.sh が見せた記憶の ID を「ターンの印」と一緒に書き、isac-memory-report が報告を書き、Stop のフックが報告の有無を読む
# （docs/superpowers/specs/2026-12-09-memory-usage-tracking-design.md）。状態は手元のファイルだけ。
#   ${ISAC_GLOBAL_DIR:-$HOME/.isac}/state/memory-report/
#     turns/<印>.json          見せた記憶（{"turn","session_id","project_id","ids":[...],"created_at"}）
#     turns/<印>.report.json   報告（{"turn","status","use":[],"skip":[],"unread":[],"reported_at"}）
#     sessions/<セッション ID> そのセッションの最新の印（1 行）
#
# どの関数も、失敗してもフックを止めない（常に 0 を返す）。ただし latest・turn_ids・read は、無いときに 1 を返す。
# 印は ^[0-9a-f]{8}$、セッション ID と記憶の ID は _injected.sh と同じ ^[A-Za-z0-9_-]{1,128}$、status は reported|forced|missing。
# macOS の bash 3.2 でも動くように、連想配列・mapfile・${var,,} は使わない。

_ISAC_REPORT_ID_RE='^[A-Za-z0-9_-]{1,128}$'
_ISAC_REPORT_TURN_RE='^[0-9a-f]{8}$'
_ISAC_REPORT_STATUS_RE='^(reported|forced|missing)$'

# 状態のディレクトリのパスを出す
isac_report_dir() {
    printf '%s' "${ISAC_GLOBAL_DIR:-$HOME/.isac}/state/memory-report"
    return 0
}

# 新しい印（8 文字の小文字 16 進）を出す
isac_report_new_turn() {
    od -An -N4 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n'
    return 0
}

# 見せた記憶の ID を turns/<印>.json に書き、sessions/<セッション ID> に最新の印を書く。形に合わない ID・印・セッションは書かない
isac_report_save_turn() {
    local sid="${1:-}" turn="${2:-}" pid="${3:-}" d id ids=""
    shift 3 2>/dev/null || shift "$#" 2>/dev/null || true
    [[ "${sid}" =~ ${_ISAC_REPORT_ID_RE} ]] || return 0
    [[ "${turn}" =~ ${_ISAC_REPORT_TURN_RE} ]] || return 0
    for id in "$@"; do
        [[ "${id}" =~ ${_ISAC_REPORT_ID_RE} ]] && ids="${ids}${id}"$'\n'
    done
    d=$(isac_report_dir)
    (
        umask 077
        mkdir -p "${d}/turns" "${d}/sessions" 2>/dev/null || exit 0
        printf '%s' "${ids}" | jq -R -s -c --arg turn "${turn}" --arg sid "${sid}" --arg pid "${pid}" \
            --arg now "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
            '{turn:$turn, session_id:$sid, project_id:$pid, ids:(split("\n") | map(select(. != ""))), created_at:$now}' \
            > "${d}/turns/${turn}.json" 2>/dev/null || { rm -f "${d}/turns/${turn}.json"; exit 0; }
        printf '%s\n' "${turn}" > "${d}/sessions/${sid}" 2>/dev/null
    ) 2>/dev/null || true
    return 0
}

# そのセッションの最新の印を消す
isac_report_clear_latest() {
    local sid="${1:-}"
    [[ "${sid}" =~ ${_ISAC_REPORT_ID_RE} ]] || return 0
    rm -f "$(isac_report_dir)/sessions/${sid}" 2>/dev/null || true
    return 0
}

# 最新の印を出す。無い・形に合わないときは何も出さず 1
isac_report_latest() {
    local sid="${1:-}" f turn
    [[ "${sid}" =~ ${_ISAC_REPORT_ID_RE} ]] || return 1
    f="$(isac_report_dir)/sessions/${sid}"
    [ -f "${f}" ] || return 1
    turn=$(head -n 1 "${f}" 2>/dev/null) || return 1
    [[ "${turn}" =~ ${_ISAC_REPORT_TURN_RE} ]] || return 1
    printf '%s\n' "${turn}"
}

# その印で見せた ID を 1 行ずつ出す。無い・読めないときは 1
isac_report_turn_ids() {
    local turn="${1:-}" f out
    [[ "${turn}" =~ ${_ISAC_REPORT_TURN_RE} ]] || return 1
    f="$(isac_report_dir)/turns/${turn}.json"
    [ -f "${f}" ] || return 1
    out=$(jq -r --arg re "${_ISAC_REPORT_ID_RE}" '.ids[]? | select(type == "string" and test($re))' "${f}" 2>/dev/null) || return 1
    [ -n "${out}" ] && printf '%s\n' "${out}"
    return 0
}

# 報告を turns/<印>.report.json に書く（上書き）。use_csv などはコンマ区切りの ID。形に合わない印・status・ID は書かない
isac_report_write() {
    local turn="${1:-}" status="${2:-}" use="${3:-}" skip="${4:-}" unread="${5:-}" d
    [[ "${turn}" =~ ${_ISAC_REPORT_TURN_RE} ]] || return 0
    [[ "${status}" =~ ${_ISAC_REPORT_STATUS_RE} ]] || return 0
    d=$(isac_report_dir)
    (
        umask 077
        mkdir -p "${d}/turns" 2>/dev/null || exit 0
        jq -n -c --arg turn "${turn}" --arg status "${status}" --arg use "${use}" --arg skip "${skip}" --arg unread "${unread}" \
            --arg re "${_ISAC_REPORT_ID_RE}" --arg now "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
            'def ids($s): $s | split(",") | map(select(test($re)));
             {turn:$turn, status:$status, use:ids($use), skip:ids($skip), unread:ids($unread), reported_at:$now}' \
            > "${d}/turns/${turn}.report.json.tmp" 2>/dev/null \
            && mv -f "${d}/turns/${turn}.report.json.tmp" "${d}/turns/${turn}.report.json" 2>/dev/null \
            || rm -f "${d}/turns/${turn}.report.json.tmp"
    ) 2>/dev/null || true
    return 0
}

# 報告の JSON を出す。無いときは 1
isac_report_read() {
    local turn="${1:-}" f
    [[ "${turn}" =~ ${_ISAC_REPORT_TURN_RE} ]] || return 1
    f="$(isac_report_dir)/turns/${turn}.report.json"
    [ -f "${f}" ] || return 1
    cat "${f}" 2>/dev/null
}

# 最後に書き換えてから 7 日を超えた turns/* と sessions/* を消す（-mtime +7 は日数を切り捨てて比べるので、実際には 8 日以上たったもの）
isac_report_prune() {
    local d
    d=$(isac_report_dir)
    [ -d "${d}" ] || return 0
    find "${d}/turns" "${d}/sessions" -type f -mtime +7 -delete 2>/dev/null || true
    return 0
}
