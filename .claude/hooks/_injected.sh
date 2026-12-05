#!/bin/bash
# _injected.sh - セッションごとに「注入した記憶の ID」を手元のファイルに覚える共通関数（フックから source する）
#
# 同じセッションで同じ記憶を何度も注入しないために、on-prompt.sh が注入した ID をここに書き、
# 次のプロンプトで /context に exclude_ids として渡す（docs/superpowers/specs/2026-12-05-context-precision-design.md）。
# 状態は手元のファイルだけ（Memory Service にはプロンプトごとに書かない）。
#   ファイル: ${ISAC_GLOBAL_DIR:-$HOME/.isac}/state/context-injected/<session_id>（1 行に 1 つの ID）
#
# どの関数も、失敗してもフックを止めない（常に 0 を返す。isac_injected_file だけは安全でない ID で 1）。
# macOS の bash 3.2 でも動くように、連想配列・mapfile・${var,,} は使わない。

_ISAC_INJECTED_ID_RE='^[A-Za-z0-9_-]{1,128}$'

# 状態ファイルのディレクトリ
_isac_injected_dir() {
    printf '%s' "${ISAC_GLOBAL_DIR:-$HOME/.isac}/state/context-injected"
}

# 安全なセッション ID なら状態ファイルのパスを出す。危険（/ や .. や空白を含む・129 文字以上・空）なら何も出さず 1 を返す
isac_injected_file() {
    local sid="${1:-}"
    [[ "${sid}" =~ ${_ISAC_INJECTED_ID_RE} ]] || return 1
    printf '%s/%s' "$(_isac_injected_dir)" "${sid}"
}

# 覚えた ID を JSON の配列で出す（ID の形に合う行だけ・重複なし・新しい 500 件）。読めない・壊れているときは []
isac_injected_ids() {
    local f out
    f=$(isac_injected_file "${1:-}") || { printf '[]'; return 0; }
    out=$(LC_ALL=C grep -a -E "${_ISAC_INJECTED_ID_RE}" "${f}" 2>/dev/null \
        | LC_ALL=C awk '{a[NR]=$0} END{for(i=NR;i>=1;i--) if(!s[a[i]]++){print a[i]; if(++n>=500) break}}' 2>/dev/null \
        | jq -R -s -c 'split("\n") | map(select(. != ""))' 2>/dev/null) || out=""
    if [ -z "${out}" ]; then out='[]'; fi
    printf '%s' "${out}"
    return 0
}

# ID を 1 行ずつ足す（ディレクトリは本人だけが読める umask 077 で作る）。形に合わない ID は書かない
isac_injected_add() {
    local sid="${1:-}" f id
    shift || true
    f=$(isac_injected_file "${sid}") || return 0
    [ "$#" -gt 0 ] || return 0
    (
        umask 077
        mkdir -p "$(_isac_injected_dir)" 2>/dev/null || exit 0
        for id in "$@"; do
            [[ "${id}" =~ ${_ISAC_INJECTED_ID_RE} ]] && printf '%s\n' "${id}"
        done >> "${f}" 2>/dev/null
    ) 2>/dev/null || true
    return 0
}

# そのセッションのファイルを消す
isac_injected_reset() {
    local f
    f=$(isac_injected_file "${1:-}") || return 0
    rm -f "${f}" 2>/dev/null || true
    return 0
}

# 最後に書き換えてから 7 日を超えたファイルを消す（-mtime +7 は日数を切り捨てて比べるので、実際には 8 日以上たったもの）
isac_injected_prune() {
    local d
    d=$(_isac_injected_dir)
    [ -d "${d}" ] || return 0
    find "${d}" -type f -mtime +7 -delete 2>/dev/null || true
    return 0
}
