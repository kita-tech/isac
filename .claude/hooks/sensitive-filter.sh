#!/bin/bash
# sensitive-filter.sh
# 機密情報をマスキングするフィルター
#
# 使用方法:
#   echo "password=secret123" | ./sensitive-filter.sh
#   ./sensitive-filter.sh "api_key=abc123"
#
# 出力形式（JSON）:
# {
#   "filtered": "マスキング後のテキスト",
#   "detected": ["password", "api_key"],
#   "is_sensitive": true/false
# }

set -e

# 入力テキスト取得
if [ -n "$1" ]; then
    INPUT_TEXT="$1"
else
    INPUT_TEXT=$(cat)
fi

# 検出パターンの定義（sensitive-patterns.json。TypeScript のマスク packages/runtime/src/mask.ts と同じファイルを読む）。
# 自分のリンクを最後までたどった先のディレクトリの定義を読む（readlink -f は macOS に無いので使わない）。
# 定義が読めない・形が不正・perl が正規表現を扱えないときは、何も出力せずに終了 3（呼び出し元は保存しない）。
definition_error() {
    echo "sensitive-filter: 検出の定義を使えません（$1）" >&2
    exit 3
}
# パスのディレクトリ部分（外部の dirname は使わない。使う外部コマンドを増やさない）
dir_of() {
    case "$1" in
        */*) local d="${1%/*}"; CDPATH= cd -P -- "${d:-/}" && pwd ;;
        *) pwd -P ;;
    esac
}
src="${BASH_SOURCE[0]}"
while [ -L "$src" ]; do
    dir=$(dir_of "$src")
    src=$(readlink "$src")
    case "$src" in /*) ;; *) src="$dir/$src" ;; esac
done
DEF_FILE="$(dir_of "$src")/sensitive-patterns.json"
[ -r "$DEF_FILE" ] || definition_error "読めません"
# 1 項目を 3 行（名前・keep_prefix・正規表現）にする。block は「begin + [\s\S]*? + end」にする
DEF_LINES=$(jq -r '
    def text: type == "string" and . != "" and (test("[\n\r]") | not);
    if type == "object" and .v == 1 and (.patterns | type) == "array" and (.patterns | length) > 0
    then . else error("form") end
    | .patterns[]
    | if type == "object" and (.name | type) == "string" and (.name | test("\\A[a-z0-9_]+\\z"))
         and ((has("keep_prefix") | not) or (.keep_prefix | type) == "boolean")
         and (if has("regex")
              then (has("block") | not) and (.regex | text)
              else (.block | type) == "object" and (.block.begin | text) and (.block.end | text) and .keep_prefix != true
              end)
      then . else error("item") end
    | .name,
      (if .keep_prefix == true then "1" else "0" end),
      (if has("regex") then .regex else .block.begin + "[\\s\\S]*?" + .block.end end)
' "$DEF_FILE" 2>/dev/null) || definition_error "形が不正です"
[ -n "$DEF_LINES" ] || definition_error "空です"
NAMES=()
KEEPS=()
REGEXES=()
while IFS= read -r name && IFS= read -r keep && IFS= read -r regex; do
    NAMES+=("$name")
    KEEPS+=("$keep")
    REGEXES+=("$regex")
done <<< "$DEF_LINES"

# 検出結果
DETECTED=()
FILTERED_TEXT="$INPUT_TEXT"
IS_SENSITIVE="false"
MASK_ERROR="false"

# 検出とマスキングを perl で行う（理由）:
#  - sed の `s/.../.../` は区切り文字 `/` を使うため、正規表現に `//`（例: postgres://）が
#    含まれると構文エラーになり、旧実装は `|| echo 原文` で fail-open して資格情報を平文漏洩していた。
#    perl は正規表現を「変数展開」で渡すため区切り衝突が原理的に起きない。
#  - grep/sed は行単位のため PEM 秘密鍵の本体（複数行 base64）をマスクできなかった。
#    perl -0777（slurp）＋パターンの [\s\S]*? で複数行ブロックをまとめてマスクする。

# 1文字でもマッチするか（perl・slurp・大小無視）。マッチ=0, 非マッチ=1 を返す。ほかの値は正規表現の誤りなど。
detect_match() {
    REGEX="$1" perl -0777 -ne 'exit(($_ =~ /$ENV{REGEX}/i) ? 0 : 1)' 2>/dev/null
}
# マスク適用（perl・slurp・大小無視・全置換）。区切り衝突なし・複数行対応。keep_prefix は捕捉 1 を残す。
apply_mask() {
    REGEX="$1" NAME="$2" KEEP="$3" perl -0777 -pe 's/$ENV{REGEX}/($ENV{KEEP} eq "1" ? $1 : "") . "[MASKED:$ENV{NAME}]"/gie' 2>/dev/null
}
# $1 の本文に $2 の正規表現が当たるか。正規表現の誤りは「当たらない」にせず終了 3（パイプの中では exit できないので、ここで見る）
matches() {
    local rc=0
    printf '%s' "$1" | detect_match "$2" || rc=$?
    case "$rc" in
        0) return 0 ;;
        1) return 1 ;;
        *) definition_error "正規表現を扱えません" ;;
    esac
}

# 各パターンでチェック・マスキング
i=0
while [ "$i" -lt "${#NAMES[@]}" ]; do
    if matches "$INPUT_TEXT" "${REGEXES[$i]}"; then
        DETECTED+=("${NAMES[$i]}")
        IS_SENSITIVE="true"
        FILTERED_TEXT=$(printf '%s' "$FILTERED_TEXT" | apply_mask "${REGEXES[$i]}" "${NAMES[$i]}" "${KEEPS[$i]}") \
            || definition_error "置き換えに失敗しました"
    fi
    i=$((i + 1))
done

# fail-closed 検証: 検出したパターンがマスク後もまだ残っていれば「マスク失敗」。
# 旧実装は失敗時に原文を出していた（fail-open）。ここでは絶対に平文を出さず、
# 残存箇所を強制的に潰し、マスク不能なら全体を安全側で伏せる。
i=0
while [ "$i" -lt "${#NAMES[@]}" ]; do
    if matches "$FILTERED_TEXT" "${REGEXES[$i]}"; then
        MASK_ERROR="true"
        RETRY=$(printf '%s' "$FILTERED_TEXT" | apply_mask "${REGEXES[$i]}" "${NAMES[$i]}" "${KEEPS[$i]}") \
            || definition_error "置き換えに失敗しました"
        if matches "$RETRY" "${REGEXES[$i]}"; then
            # それでも残る＝安全に潰せない。機密を絶対に漏らさないため全体を伏せる。
            FILTERED_TEXT="[MASKED:masking-failed]"
            break
        fi
        FILTERED_TEXT="$RETRY"
    fi
    i=$((i + 1))
done

# JSON出力用に配列を整形（重複除去。database_url 等は複数パターンが同名のため）
DETECTED_JSON="[]"
if [ ${#DETECTED[@]} -gt 0 ]; then
    DETECTED_JSON=$(printf '%s\n' "${DETECTED[@]}" | jq -R . | jq -s 'unique')
fi

# 結果をJSON出力（masking_error は後方互換の追加フィールド。true ならマスク失敗を通知）
jq -n \
    --arg filtered "$FILTERED_TEXT" \
    --argjson detected "$DETECTED_JSON" \
    --argjson is_sensitive "$IS_SENSITIVE" \
    --argjson masking_error "$MASK_ERROR" \
    '{filtered: $filtered, detected: $detected, is_sensitive: $is_sensitive, masking_error: $masking_error}'
