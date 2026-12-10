#!/bin/bash
# _memory_report.sh - 「見せた記憶のうち、どれを使ったか」の報告の状態を手元のファイルに覚える共通関数（フックとコマンドから source する）
#
# on-prompt.sh が見せた記憶の ID を「ターンの印」と一緒に書き、isac-memory-report が報告を書き、Stop のフックが報告の有無を読む
# （docs/superpowers/specs/2026-12-09-memory-usage-tracking-design.md）。確定した報告は、memory-report-send.sh が Memory Service に送る
# （isac_report_spawn_send が裏で起動する。docs/superpowers/specs/2026-12-10-memory-usage-stage2-design.md）。
#   ${ISAC_GLOBAL_DIR:-$HOME/.isac}/state/memory-report/
#     turns/<印>.json          見せた記憶（{"turn","session_id","project_id","ids":[...],"created_at"}。接続先が分かれば "memory_url" も）
#     turns/<印>.reasons.json  索引に出た理由（{"<記憶 ID>": {"layer","score","weight","terms":[一致した語]}}。本文は残さない）
#     turns/<印>.report.json   報告（{"turn","status","use":[],"skip":[],"unread":[],"reported_at"}）
#     sessions/<セッション ID> そのセッションの最新の印（1 行）
#     turns/<印>.blocked       Stop のフックが一度止めた印
#     turns/<印>.done          確定した印（isac_report_finalize。もう書き換えない）
#     turns/<印>.sent          Memory Service に送った印（.rejected は断られた印か、送信を止めている（ISAC_SKIP_USAGE_SEND=1）印。どちらも、もう送らない）
#
# 注入の形（index か summary）は isac_context_mode が 1 か所で決める（on-prompt.sh・on-session-start.sh が使う）。
#
# どの関数も、失敗してもフックを止めない（常に 0 を返す）。ただし latest・turn_ids・read は無いときに 1、
# write は書けなかったときに 1、save_turn は同じ印がすでにあるときに 1、project_ready は用意が無いときに 1 を返す。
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

# 見せた記憶の ID を turns/<印>.json に書き、sessions/<セッション ID> に最新の印を書く。形に合わない ID・印・セッションは書かない。
# 同じ印の turns/<印>.json がすでにあれば（ほかの発言の印とぶつかった）、上書きせず最新の印も変えずに 1 を返す（呼ぶ側が印を作り直す）。
# ファイルは noclobber（O_EXCL）で作るので、同時に 2 つが同じ印を作っても片方だけが書く。
# 変数 ISAC_REPORT_MEMORY_URL が空でなければ、記憶を読んだ接続先として memory_url に書く（ほかの接続先に記録を送らないため）
isac_report_save_turn() {
    local sid="${1:-}" turn="${2:-}" pid="${3:-}" d id ids="" rc=0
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
        [ -e "${d}/turns/${turn}.json" ] && exit 2
        # 空のファイルを排他的に作る（すでにあれば失敗）。作れたものだけに書く
        ( set -C; : > "${d}/turns/${turn}.json" ) 2>/dev/null || { [ -e "${d}/turns/${turn}.json" ] && exit 2; exit 0; }
        printf '%s' "${ids}" | jq -R -s -c --arg turn "${turn}" --arg sid "${sid}" --arg pid "${pid}" \
            --arg now "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg url "${ISAC_REPORT_MEMORY_URL:-}" \
            '{turn:$turn, session_id:$sid, project_id:$pid, ids:(split("\n") | map(select(. != ""))), created_at:$now}
             + (if $url == "" then {} else {memory_url:$url} end)' \
            >| "${d}/turns/${turn}.json" 2>/dev/null || { rm -f "${d}/turns/${turn}.json"; exit 0; }
        printf '%s\n' "${turn}" > "${d}/sessions/${sid}" 2>/dev/null
        exit 0
    ) 2>/dev/null || rc=$?
    [ "${rc}" = 2 ] && return 1
    return 0
}

# 標準入力の JSON オブジェクト（索引に出た理由）を turns/<印>.reasons.json に書く。形に合わない印・オブジェクトでない入力は書かない
isac_report_save_reasons() {
    local turn="${1:-}" d
    [[ "${turn}" =~ ${_ISAC_REPORT_TURN_RE} ]] || return 0
    d="$(isac_report_dir)/turns"
    (
        umask 077
        mkdir -p "${d}" 2>/dev/null || exit 0
        # 置き換える先がディレクトリだと mv がその中へ入れてしまうので、先に断る
        if [ ! -d "${d}/${turn}.reasons.json" ] \
            && jq -c -e 'select(type == "object")' > "${d}/${turn}.reasons.json.tmp" 2>/dev/null \
            && mv -f "${d}/${turn}.reasons.json.tmp" "${d}/${turn}.reasons.json" 2>/dev/null; then
            exit 0
        fi
        rm -f "${d}/${turn}.reasons.json.tmp"
        exit 0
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

# 報告を turns/<印>.report.json に書く（上書き。一時ファイルに書いてから置き換えるので、書けなければ前の報告が残る）。
# use_csv などはコンマ区切りの ID。形に合わない印・status は書かず 1、形に合わない ID は落とす。書けなかったときも 1
isac_report_write() {
    local turn="${1:-}" status="${2:-}" use="${3:-}" skip="${4:-}" unread="${5:-}" d
    [[ "${turn}" =~ ${_ISAC_REPORT_TURN_RE} ]] || return 1
    [[ "${status}" =~ ${_ISAC_REPORT_STATUS_RE} ]] || return 1
    d=$(isac_report_dir)
    (
        umask 077
        mkdir -p "${d}/turns" 2>/dev/null || exit 1
        if jq -n -c --arg turn "${turn}" --arg status "${status}" --arg use "${use}" --arg skip "${skip}" --arg unread "${unread}" \
            --arg re "${_ISAC_REPORT_ID_RE}" --arg now "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
            'def ids($s): $s | split(",") | map(select(test($re)));
             {turn:$turn, status:$status, use:ids($use), skip:ids($skip), unread:ids($unread), reported_at:$now}' \
            > "${d}/turns/${turn}.report.json.tmp" 2>/dev/null \
            && mv -f "${d}/turns/${turn}.report.json.tmp" "${d}/turns/${turn}.report.json" 2>/dev/null; then
            exit 0
        fi
        rm -f "${d}/turns/${turn}.report.json.tmp"
        exit 1
    ) 2>/dev/null || return 1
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

# 印を確定する（Stop のフックと、Stop が来なかった前の発言のうち報告のあるものを次の発言の始めに片付ける on-prompt.sh が使う。
# 同じ確定を 1 か所で。報告の無い前の発言は on-prompt.sh では確定しない）
#   報告あり・<印>.blocked なし → status は reported のまま
#   報告あり・<印>.blocked あり → status を forced に書き換える（区分ごとの ID は保つ）
#   報告なし                    → status missing の報告を書く
# そのあと <印>.done を作り、use・skip の ID を注入の覚え書き（_injected.sh の isac_injected_add。読み込んであれば）に足し、
# そのセッションの最新の印を消す。unread は足さない（次の発言でまた見せる）。すでに .done がある印・見せた ID の記録が無い印は
# 確定せず、最新の印だけを消す。$1: セッション ID、$2: 印
isac_report_finalize() {
    local sid="${1:-}" turn="${2:-}" d report keep
    [[ "${sid}" =~ ${_ISAC_REPORT_ID_RE} ]] || return 0
    [[ "${turn}" =~ ${_ISAC_REPORT_TURN_RE} ]] || return 0
    d="$(isac_report_dir)/turns"
    if [ -e "${d}/${turn}.done" ] || [ -z "$(isac_report_turn_ids "${turn}" 2>/dev/null)" ]; then
        isac_report_clear_latest "${sid}" || true
        return 0
    fi
    if report=$(isac_report_read "${turn}" 2>/dev/null) && [ -n "${report}" ]; then
        if [ -e "${d}/${turn}.blocked" ]; then
            isac_report_write "${turn}" forced "$(_isac_report_csv "${report}" use)" "$(_isac_report_csv "${report}" skip)" \
                "$(_isac_report_csv "${report}" unread)" || true
        fi
    else
        report=""
        isac_report_write "${turn}" missing "" "" "" || true
    fi
    ( umask 077; : > "${d}/${turn}.done" ) 2>/dev/null || true
    keep=$(printf '%s\n' "${report}" | jq -r --arg re "${_ISAC_REPORT_ID_RE}" \
        '(.use // []) + (.skip // []) | .[] | strings | select(test($re))' 2>/dev/null) || keep=""
    if [ -n "${keep}" ] && declare -F isac_injected_add > /dev/null 2>&1; then
        # shellcheck disable=SC2086  # 形を確かめた ID だけなので、展開しても * などは入らない
        isac_injected_add "${sid}" ${keep} || true
    fi
    isac_report_clear_latest "${sid}" || true
    return 0
}

# 報告の JSON（$1）の区分（$2）の ID をコンマでつないで出す
_isac_report_csv() {
    printf '%s\n' "${1:-}" | jq -r --arg k "${2:-}" '(.[$k] // []) | map(strings) | join(",")' 2>/dev/null || true
}

# 送信役（memory-report-send.sh）を裏で起動して、すぐ戻る（標準入出力を切り離さないと、フックが終わるまで待たされる）。
# 呼んだフックの隣（_ISAC_HOOK_DIR）に無ければ ~/.isac/hooks のものを使い、どこにも無ければ何もしない
isac_report_spawn_send() {
    local f
    [ "${ISAC_SKIP_USAGE_SEND:-}" = "1" ] && return 0
    for f in "${_ISAC_HOOK_DIR:-}/memory-report-send.sh" "${ISAC_GLOBAL_DIR:-$HOME/.isac}/hooks/memory-report-send.sh"; do
        [ -f "${f}" ] || continue
        nohup bash "${f}" < /dev/null > /dev/null 2>&1 &
        return 0
    done
    return 0
}

# プロジェクトが記憶の索引の用意をしているか（用意があれば 0、無ければ 1）。用意 = 次の 3 つがそろっている:
#   - Stop のフック on-stop-memory-report.sh の登録が、プロジェクトの .claude/settings.json か settings.local.json にある
#   - isac-memory-report の許可（Bash(isac-memory-report:*)）が、そのどちらかか本人の settings.json にある
#   - isac-memory-report が呼べる（PATH にあるか、~/.local/bin/isac-memory-report が実行できる。isac update が置く）
# フックと許可は isac init が書く。isac update はフックのファイルを新しくするだけで settings を変えないので、init を流し直すまでは
# 用意が無い（索引を出すと、毎回の発言で許可の確認が出て、Stop のフックも動かず報告が確定しない）。コマンドが無いと報告が失敗し、
# 毎回止められる。
# プロジェクトは CLAUDE_PROJECT_DIR（無ければ今のディレクトリ）、本人の設定は CLAUDE_CONFIG_DIR（無ければ ~/.claude）。
# プロジェクトの 2 つ（フックと許可）と本人の 1 つ（許可だけ）は別々に読む（プロジェクトが HOME のとき、プロジェクトの
# settings.json と本人の settings.json は同じファイルになるが、プロジェクトのものとしても数える）。
# 足りないものを _ISAC_READY_MISSING に入れる（hook・permission・command。ログ用）。JSON でないファイルは無いものとみなす
isac_report_project_ready() {
    local pdir="${CLAUDE_PROJECT_DIR:-$PWD}" user="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json" f r hook=0 perm=0 cmd=0
    # 1 行目: Stop のフックの登録があるか、2 行目: 許可があるか（どちらも true か false。JSON でなければ何も出ない）
    local q='
        ([.hooks.Stop? | arrays | .[] | .hooks? | arrays | .[] | .command? | strings | select(contains("on-stop-memory-report.sh"))] | length > 0),
        ([.permissions.allow? | arrays | .[] | strings] | index("Bash(isac-memory-report:*)") != null)'
    for f in "${pdir}/.claude/settings.json" "${pdir}/.claude/settings.local.json"; do
        [ -f "${f}" ] || continue
        r=$(jq -r "${q}" "${f}" 2>/dev/null | paste -sd ' ' -) || r=""
        case "${r}" in "true "*) hook=1 ;; esac
        case "${r}" in *" true") perm=1 ;; esac
    done
    # 本人の settings.json は許可だけを見る（フックの登録はプロジェクトの settings だけ）
    if [ "${perm}" = 0 ] && [ -f "${user}" ]; then
        r=$(jq -r "${q}" "${user}" 2>/dev/null | paste -sd ' ' -) || r=""
        case "${r}" in *" true") perm=1 ;; esac
    fi
    if command -v isac-memory-report > /dev/null 2>&1 || [ -x "${HOME}/.local/bin/isac-memory-report" ]; then
        cmd=1
    fi
    _ISAC_READY_MISSING=""
    [ "${hook}" = 1 ] || _ISAC_READY_MISSING="hook"
    [ "${perm}" = 1 ] || _ISAC_READY_MISSING="${_ISAC_READY_MISSING:+${_ISAC_READY_MISSING},}permission"
    [ "${cmd}" = 1 ] || _ISAC_READY_MISSING="${_ISAC_READY_MISSING:+${_ISAC_READY_MISSING},}command"
    [ -z "${_ISAC_READY_MISSING}" ]
}

# 注入の形を決め、ISAC_CONTEXT_MODE_RESOLVED（index か summary）と ISAC_CONTEXT_MODE_REASON（ログ用）に入れる。
# $( ) の中ではなく、そのまま呼ぶこと（変数に結果を残すため）。
#   - 環境変数 ISAC_CONTEXT_MODE → ~/.isac/config.yaml の context_mode の順に読み、summary ならいつも summary
#   - それ以外（index・知らない値・無し）は、プロジェクトが索引の用意をしている（isac_report_project_ready）ときだけ index。
#     用意が無ければ summary（ISAC_CONTEXT_MODE=index でも、用意の無いプロジェクトに索引を強いない）
isac_context_mode() {
    local mode="${ISAC_CONTEXT_MODE:-}" cfg="${ISAC_GLOBAL_DIR:-$HOME/.isac}/config.yaml"
    if [ -z "${mode}" ] && [ -f "${cfg}" ]; then
        mode=$(grep -E "^context_mode:" "${cfg}" 2>/dev/null | head -1 | sed "s/^context_mode:[[:space:]]*//; s/[[:space:]]\{1,\}#.*\$//; s/[[:space:]]*\$//" | tr -d '"'"'" || true)
    fi
    if [ "${mode}" = "summary" ]; then
        ISAC_CONTEXT_MODE_RESOLVED="summary"
        ISAC_CONTEXT_MODE_REASON="configured"
    elif isac_report_project_ready; then
        ISAC_CONTEXT_MODE_RESOLVED="index"
        ISAC_CONTEXT_MODE_REASON="ready"
    else
        ISAC_CONTEXT_MODE_RESOLVED="summary"
        ISAC_CONTEXT_MODE_REASON="not_ready(missing=${_ISAC_READY_MISSING})"
    fi
    return 0
}

# 最後に書き換えてから 7 日を超えた turns/* と sessions/* を消す（-mtime +7 は日数を切り捨てて比べるので、実際には 8 日以上たったもの）
isac_report_prune() {
    local d
    d=$(isac_report_dir)
    [ -d "${d}" ] || return 0
    find "${d}/turns" "${d}/sessions" -type f -mtime +7 -delete 2>/dev/null || true
    return 0
}
