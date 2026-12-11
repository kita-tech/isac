#!/bin/bash
# _memory_report.sh - 「見せた記憶のうち、どれを使ったか」の報告の状態を手元のファイルに覚える共通関数（フックとコマンドから source する）
#
# on-prompt.sh が発言ごとの「ターンの印」を書き、isac-memory-report find が見せた記憶の ID を足し、isac-memory-report が報告を書き、
# Stop のフックが報告の有無を読む（docs/superpowers/specs/2026-12-11-memory-scene-selection-design.md）。確定した報告は、memory-report-send.sh が Memory Service に送る
# （isac_report_spawn_send が裏で起動する。docs/superpowers/specs/2026-12-10-memory-usage-stage2-design.md）。
#   ${ISAC_GLOBAL_DIR:-$HOME/.isac}/state/memory-report/
#     turns/<印>.json          見せた記憶（{"turn","session_id","project_id","ids":[...],"created_at"}。接続先が分かれば "memory_url" も）。
#                              場面で引く発言（isac-memory-report find）の印は "matched"（{"<記憶 ID>":[合った場面]}。extra＝場面の外から言葉で
#                              合った・none＝場面の無い記憶）を持ち、find の後は "scenes"（選んだ場面）も持つ
#     turns/<印>.reasons.json  索引に出た理由（場面で引く前の版が書いたもの。今は書かないし、送信役も読まない（残っていれば送信で消す）。{"<記憶 ID>": {"layer","score","weight","terms":[一致した語]}}。本文は残さない）
#     turns/<印>.report.json   報告（{"turn","status","use":[],"skip":[],"unread":[],"reported_at"}）
#     sessions/<セッション ID> そのセッションの最新の印（1 行）
#     turns/<印>.json.lock     <印>.json を書き換えている間だけある鍵（isac_report_add_found）
#     turns/<印>.blocked       Stop のフックが一度止めた印
#     turns/<印>.done          確定した印（isac_report_finalize。もう書き換えない）
#     turns/<印>.sent          Memory Service に送った印（.rejected は断られた印か、送信を止めている（ISAC_SKIP_USAGE_SEND=1）印か、記憶を出せずに検査から外した印。どれも、もう送らない）
#   ${ISAC_GLOBAL_DIR:-$HOME/.isac}/state/memory-seen/<セッション ID>  その会話で見出しを出した記憶の ID（1 行に 1 つ）
#
# 注入の形（index か summary）は isac_context_mode が 1 か所で決める（on-prompt.sh・on-session-start.sh が使う）。
#
# どの関数も、失敗してもフックを止めない（常に 0 を返す）。ただし latest・turn_ids・read は無いときに 1、is_find・found・is_exempt は違うときに 1、
# write・add_found は書けなかったときに 1、save_turn は同じ印がすでにあるときに 1、project_ready は用意が無いときに 1 を返す。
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
# 変数 ISAC_REPORT_MEMORY_URL が空でなければ、記憶を読んだ接続先として memory_url に書く（ほかの接続先に記録を送らないため）。
# 変数 ISAC_REPORT_FIND が 1 なら、場面で引く発言の印として matched（空）を書く（ID は find の後に isac_report_add_found が足す）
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
            --arg now "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg url "${ISAC_REPORT_MEMORY_URL:-}" --arg find "${ISAC_REPORT_FIND:-}" \
            '{turn:$turn, session_id:$sid, project_id:$pid, ids:(split("\n") | map(select(. != ""))), created_at:$now}
             + (if $url == "" then {} else {memory_url:$url} end)
             + (if $find == "1" then {matched:{}} else {} end)' \
            >| "${d}/turns/${turn}.json" 2>/dev/null || { rm -f "${d}/turns/${turn}.json"; exit 0; }
        printf '%s\n' "${turn}" > "${d}/sessions/${sid}" 2>/dev/null
        exit 0
    ) 2>/dev/null || rc=$?
    [ "${rc}" = 2 ] && return 1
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

# その印で見せた ID を 1 行ずつ出す。見せた ID が空なら何も出さず 0。無い・読めない・ids が配列でないときは 1
isac_report_turn_ids() {
    local turn="${1:-}" f out
    [[ "${turn}" =~ ${_ISAC_REPORT_TURN_RE} ]] || return 1
    f="$(isac_report_dir)/turns/${turn}.json"
    [ -f "${f}" ] || return 1
    jq -e '(.ids | type) == "array"' "${f}" > /dev/null 2>&1 || return 1
    out=$(jq -r --arg re "${_ISAC_REPORT_ID_RE}" '.ids[]? | select(type == "string" and test($re))' "${f}" 2>/dev/null) || return 1
    [ -n "${out}" ] && printf '%s\n' "${out}"
    return 0
}

# 場面で引く発言（isac-memory-report find）の印なら 0
isac_report_is_find() {
    _isac_report_turn_test "${1:-}" '(.matched | type) == "object"'
}

# その印で find を済ませていれば 0
isac_report_found() {
    _isac_report_turn_test "${1:-}" '(.scenes | type) == "array"'
}

# 記憶を出せずに検査から外した印（find で引く印で、isac_report_exempt の後。報告が無い）なら 0
isac_report_is_exempt() {
    local d
    isac_report_is_find "${1:-}" || return 1
    d="$(isac_report_dir)/turns"
    [ -e "${d}/$1.done" ] && [ -e "${d}/$1.rejected" ] && [ ! -e "${d}/$1.report.json" ]
}

# find の呼び方を出す（on-prompt.sh・Stop のフック・isac-memory-report が使う）。$1: 印（分からなければ <印>）
isac_report_find_usage() {
    echo "isac-memory-report find --turn ${1:-<印>} --scene <場面,…> '<これからする作業を 1〜2 行で>'"
    echo "（場面: design 設計・build 実装・test テスト・review PR とレビュー・release リリース・investigate 調査・operate 起動と操作。これから通りそうなものをすべて。無ければ none）"
}

# 要確認の記憶の確かめ方を出す（on-prompt.sh と isac-memory-report が使う）
isac_report_review_howto() {
    echo "（⚠️要確認 の記憶は、今のコードと照らして判断すること。問題なければ PATCH /memory/{id} で review_flag を null に、古ければ廃止する。作業中に古い・誤りと気づいた記憶は POST /memory/{id}/feedback で報告する）"
}

# turns/<印>.json（$1）が jq の条件（$2）に合えば 0、合わない・無い・読めないなら 1
_isac_report_turn_test() {
    [[ "${1:-}" =~ ${_ISAC_REPORT_TURN_RE} ]] || return 1
    jq -e "$2" "$(isac_report_dir)/turns/$1.json" > /dev/null 2>&1 || return 1
    return 0
}

# 鍵（ファイル $1）を取る。最大 2 秒ほど待ち、取れなければ 1。30 秒以上前の鍵は、持ち主が途中で止まったものとして奪う。
# mkdir ではなく noclobber（O_EXCL）で作る: uutils の mkdir（Ubuntu 25.10 以降）は、同時に 2 つが成功することがある
_isac_report_lock() {
    local lock="$1" made i
    for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
        ( set -C; : > "${lock}" ) 2>/dev/null && return 0
        made=$(stat -c %Y "${lock}" 2>/dev/null || stat -f %m "${lock}" 2>/dev/null) || made=""  # GNU か macOS
        if [[ "${made}" =~ ^[0-9]+$ ]] && [ $(( $(date +%s) - made )) -ge 30 ]; then
            rm -f "${lock}" 2>/dev/null || true
        else
            sleep 0.1
        fi
    done
    return 1
}

# find で合った記憶（標準入力の [{"id","scenes":[合った場面]}]）と選んだ場面（$2。コンマ区切り）を、印（$1）に足す。
# ids は今のものの後ろに重複なく足し、matched は場面を合わせる（ふつうの場面が付いたら、extra は除く）。合った記憶が変わるので、
# 書いてあった報告は消す。並列に呼ばれても互いの ID を消さないように、印ごとの鍵を取って読み書きする。
# 鍵を取れない・書けない・場面で引く発言の印でない・入力が配列でないときは、何も変えずに 1
isac_report_add_found() {
    local turn="${1:-}" scenes="${2:-}" d tmp
    isac_report_is_find "${turn}" || return 1
    d="$(isac_report_dir)/turns"
    (
        umask 077
        _isac_report_lock "${d}/${turn}.json.lock" || exit 1
        tmp=""
        trap '[ -z "${tmp}" ] || rm -f "${tmp}"; rm -f "${d}/${turn}.json.lock"' EXIT
        tmp=$(mktemp "${d}/${turn}.json.tmp.XXXXXX") || exit 1
        if jq -s -c -e --arg scenes "${scenes}" --arg re "${_ISAC_REPORT_ID_RE}" '
                def uniq: reduce .[] as $x ([]; if index($x) then . else . + [$x] end);
                if length != 2 or (.[1] | type) != "array" then error("入力が配列でない") else . end
                | (.[1] | map(objects | select((.id | type) == "string" and (.id | test($re))))) as $add
                | .[0]
                | .ids = ((.ids // []) + ($add | map(.id)) | uniq)
                | reduce $add[] as $m (.;
                    .matched[$m.id] = ((.matched[$m.id] // []) + [$m.scenes[]? | strings] | uniq
                        | if any(.[]; . != "extra") then map(select(. != "extra")) else . end))
                | .scenes = ((.scenes // []) + ($scenes | split(",") | map(select(. != ""))) | uniq)' \
                "${d}/${turn}.json" /dev/stdin > "${tmp}" 2>/dev/null \
            && mv -f "${tmp}" "${d}/${turn}.json" 2>/dev/null \
            && rm -f "${d}/${turn}.report.json" 2>/dev/null; then
            exit 0
        fi
        exit 1
    ) 2>/dev/null || return 1
    return 0
}

# 記憶を出せなかった印を、検査からも送信からも外す（確定済みにして、最新の印がこれなら消す）。作業を止めないため
isac_report_exempt() {
    local turn="${1:-}" d sid
    [[ "${turn}" =~ ${_ISAC_REPORT_TURN_RE} ]] || return 0
    d="$(isac_report_dir)/turns"
    ( umask 077; : > "${d}/${turn}.done"; : > "${d}/${turn}.rejected" ) 2>/dev/null || true
    sid=$(jq -r '.session_id // ""' "${d}/${turn}.json" 2>/dev/null) || sid=""
    if [ "$(isac_report_latest "${sid}" 2>/dev/null)" = "${turn}" ]; then
        isac_report_clear_latest "${sid}" || true
    fi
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
# そのセッションの最新の印を消す。unread は足さない（古い形の印の索引では、次の発言でまた見せる。find では、見出しをこの会話で 2 回
# 出さないので（isac_seen_*）、また出るのは圧縮・クリアの後だけ）。すでに .done がある印・見せた ID の記録が無い（読めない）印は
# 確定せず、最新の印だけを消す。$1: セッション ID、$2: 印
isac_report_finalize() {
    local sid="${1:-}" turn="${2:-}" d report keep
    [[ "${sid}" =~ ${_ISAC_REPORT_ID_RE} ]] || return 0
    [[ "${turn}" =~ ${_ISAC_REPORT_TURN_RE} ]] || return 0
    d="$(isac_report_dir)/turns"
    if [ -e "${d}/${turn}.done" ] || ! isac_report_turn_ids "${turn}" > /dev/null 2>&1; then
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

# その会話で見出しを出した記憶を覚える（isac-memory-report find が、同じ見出しを 2 回出さないため。_injected.sh と同じ作り）
_isac_seen_dir() {
    printf '%s' "${ISAC_GLOBAL_DIR:-$HOME/.isac}/state/memory-seen"
}

# 覚えた ID を JSON の配列で出す（形に合う行だけ・重複なし）。無い・読めない・危険なセッション ID なら []
isac_seen_ids() {
    local out=""
    if [[ "${1:-}" =~ ${_ISAC_REPORT_ID_RE} ]]; then
        out=$(LC_ALL=C grep -a -E "${_ISAC_REPORT_ID_RE}" "$(_isac_seen_dir)/$1" 2>/dev/null | LC_ALL=C sort -u \
            | jq -R -s -c 'split("\n") | map(select(. != ""))' 2>/dev/null) || out=""
    fi
    printf '%s' "${out:-[]}"
    return 0
}

# ID を 1 行ずつ足す（本人だけが読める umask 077 で作る）。形に合わない ID は書かない
isac_seen_add() {
    local sid="${1:-}" id
    [[ "${sid}" =~ ${_ISAC_REPORT_ID_RE} ]] || return 0
    shift
    [ "$#" -gt 0 ] || return 0
    (
        umask 077
        mkdir -p "$(_isac_seen_dir)" 2>/dev/null || exit 0
        for id in "$@"; do
            [[ "${id}" =~ ${_ISAC_REPORT_ID_RE} ]] && printf '%s\n' "${id}"
        done >> "$(_isac_seen_dir)/${sid}" 2>/dev/null
    ) 2>/dev/null || true
    return 0
}

# そのセッションのファイルを消す
isac_seen_reset() {
    [[ "${1:-}" =~ ${_ISAC_REPORT_ID_RE} ]] || return 0
    rm -f "$(_isac_seen_dir)/$1" 2>/dev/null || true
    return 0
}

# 最後に書き換えてから 7 日を超えたファイルを消す（-mtime +7 なので、実際には 8 日以上たったもの）
isac_seen_prune() {
    [ -d "$(_isac_seen_dir)" ] || return 0
    find "$(_isac_seen_dir)" -type f -mtime +7 -delete 2>/dev/null || true
    return 0
}
