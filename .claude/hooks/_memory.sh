#!/bin/bash
# _memory.sh - Memory Service を呼ぶときの共通関数（フックから source する）
#
# Memory Service で認証を有効にしている（REQUIRE_AUTH=true）とき、API キーを付けて呼ぶ。
# API キーは次の順で探す（無ければ付けない。認証が無効なら従来どおり動く）:
#   1. 環境変数 ISAC_MEMORY_API_KEY
#   2. ~/.isac/config.yaml の memory_api_key（ファイルは本人だけが読める 600 にすること）
#
# キーはコマンドラインに載せず、ヘッダのファイル（プロセス置換）で curl に渡す（ps で他のユーザーから見えないように）。

isac_memory_api_key() {
    if [ -n "${ISAC_MEMORY_API_KEY:-}" ]; then
        printf '%s' "${ISAC_MEMORY_API_KEY}"
        return 0
    fi
    grep -E '^memory_api_key:' "${ISAC_GLOBAL_DIR:-$HOME/.isac}/config.yaml" 2>/dev/null | head -1 \
        | sed 's/^memory_api_key:[[:space:]]*//; s/[[:space:]]\{1,\}#.*$//; s/[[:space:]]*$//' | tr -d '"'"'" || true
}

# curl と同じ引数で呼ぶ。API キーがあれば X-API-Key ヘッダを付ける
isac_curl() {
    local key
    key=$(isac_memory_api_key)
    if [ -n "${key}" ]; then
        curl -H @<(printf 'X-API-Key: %s\n' "${key}") "$@"
    else
        curl "$@"
    fi
}
