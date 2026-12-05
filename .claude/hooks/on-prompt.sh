#!/bin/bash
# on-prompt.sh
# プロンプト送信時にMemory Serviceから関連記憶を取得
#
# 使用方法: prompt_submit hookとして設定
# トークン予算: 2000 tokens (設定可能)

# 自動要約のワーカーが動かす claude -p の中では何もしない（再帰と、要約用のセッションへの注入・記録を防ぐ）
[ "${ISAC_AUTO_SUMMARY_WORKER:-}" = "1" ] && exit 0

set -e

# stdin JSON から prompt を取得（公式 hooks 仕様）
INPUT=$(cat)
QUERY=$(echo "$INPUT" | jq -r '.prompt // ""' 2>/dev/null || echo "")

# 環境変数
ISAC_GLOBAL_DIR="${ISAC_GLOBAL_DIR:-$HOME/.isac}"
MEMORY_URL="${MEMORY_SERVICE_URL:-http://localhost:8100}"
MAX_TOKENS="${MEMORY_MAX_TOKENS:-2000}"
# Memory Service は max_tokens を 1〜100000 で受ける（範囲の外は 422 で、何も注入されない）。範囲に丸める
case "$MAX_TOKENS" in
    ''|*[!0-9]*) MAX_TOKENS=2000 ;;
esac
# 先頭の 0 を落としてから比べる（0000500 を桁数で「大きすぎる」と見ないように。JSON の数は先頭に 0 を置けないので、送る値も揃える）
MAX_TOKENS="${MAX_TOKENS#"${MAX_TOKENS%%[!0]*}"}"
MAX_TOKENS="${MAX_TOKENS:-0}"
if [ "${#MAX_TOKENS}" -gt 6 ] || [ "$MAX_TOKENS" -gt 100000 ]; then MAX_TOKENS=100000; fi
if [ "$MAX_TOKENS" -lt 1 ]; then MAX_TOKENS=1; fi
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Memory Service を呼ぶ共通関数（API キーを付ける isac_curl）。プロジェクトに _memory.sh のリンクがまだ無い
# （isac update のあと isac init をまだ流していない）ときは ~/.isac/hooks から読み、それも無ければ素の curl で動く
_ISAC_HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "${_ISAC_HOOK_DIR}/_memory.sh" ]; then
    source "${_ISAC_HOOK_DIR}/_memory.sh"
elif [ -f "${ISAC_GLOBAL_DIR:-$HOME/.isac}/hooks/_memory.sh" ]; then
    source "${ISAC_GLOBAL_DIR:-$HOME/.isac}/hooks/_memory.sh"
else
    isac_curl() { curl "$@"; }
fi
# 同じセッションで注入した記憶を覚える共通関数（_injected.sh）。無ければ（isac update のあと isac init をまだ流していない）
# 何もしない関数で動く（毎回同じ記憶が入るだけで、注入は止まらない）
if [ -f "${_ISAC_HOOK_DIR}/_injected.sh" ]; then
    source "${_ISAC_HOOK_DIR}/_injected.sh"
elif [ -f "${ISAC_GLOBAL_DIR:-$HOME/.isac}/hooks/_injected.sh" ]; then
    source "${ISAC_GLOBAL_DIR:-$HOME/.isac}/hooks/_injected.sh"
else
    isac_injected_ids() { printf '[]'; }
    isac_injected_add() { return 0; }
fi
source "${SCRIPT_DIR}/_log.sh"

# グローバル設定からMemory URLを取得
if [ -z "${MEMORY_SERVICE_URL:-}" ] && [ -f "${ISAC_GLOBAL_DIR}/config.yaml" ]; then
    CONFIGURED_URL=$(grep -E "^memory_service_url:" "${ISAC_GLOBAL_DIR}/config.yaml" 2>/dev/null | sed 's/memory_service_url:[[:space:]]*//' | sed 's/[[:space:]]\{1,\}#.*$//; s/[[:space:]]*$//' | tr -d '"' || true)
    if [ -n "$CONFIGURED_URL" ]; then
        MEMORY_URL="$CONFIGURED_URL"
    fi
fi

# クエリが空の場合はスキップ
if [ -z "$QUERY" ]; then
    isac_log "on-prompt" "SKIP reason=empty_query"
    exit 0
fi

# isac status コマンドの検出: バージョン情報を含むフル出力を注入
if echo "$QUERY" | grep -qiE '^isac[[:space:]]+status'; then
    ISAC_BIN="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/bin/isac"
    if [ -x "$ISAC_BIN" ]; then
        echo ""
        echo "## ISAC Status (CLI出力)"
        echo "以下は \`isac status\` コマンドの実際の出力です。この内容をそのまま表示してください。"
        echo '```'
        "$ISAC_BIN" status 2>/dev/null | sed 's/\x1b\[[0-9;]*m//g' || true
        echo '```'
        echo ""
    fi
fi

# Memory Serviceが起動していない場合はスキップ
if ! isac_curl -s --connect-timeout 1 "$MEMORY_URL/health" > /dev/null 2>&1; then
    isac_log "on-prompt" "SKIP reason=memory_down"
    exit 0
fi

# プロジェクトIDとTeam IDを解決
if [ -f "$SCRIPT_DIR/resolve-project.sh" ]; then
    RESOLVE_RESULT=$(bash "$SCRIPT_DIR/resolve-project.sh" 2>/dev/null || echo '{"project_id":"default","source":"default","team_id":""}')
    PROJECT_ID=$(echo "$RESOLVE_RESULT" | jq -r '.project_id // "default"' 2>/dev/null || echo "default")
    PROJECT_SOURCE=$(echo "$RESOLVE_RESULT" | jq -r '.source // "default"' 2>/dev/null || echo "default")
    PROJECT_WARNING=$(echo "$RESOLVE_RESULT" | jq -r '.warning // empty' 2>/dev/null || echo "")
    SUGGESTIONS=$(echo "$RESOLVE_RESULT" | jq -r '.suggestions // []' 2>/dev/null || echo "[]")
    TEAM_ID=$(echo "$RESOLVE_RESULT" | jq -r '.team_id // ""' 2>/dev/null || echo "")
else
    PROJECT_ID="default"
    PROJECT_SOURCE="default"
    PROJECT_WARNING="プロジェクトが設定されていません"
    SUGGESTIONS="[]"
    TEAM_ID=""
fi

# 警告がある場合は出力
if [ -n "$PROJECT_WARNING" ]; then
    echo ""
    echo "## ⚠️ プロジェクト設定の警告"
    echo "$PROJECT_WARNING"
    echo ""

    # 登録済みプロジェクトリストを表示
    PROJECTS=$(isac_curl -s --max-time 3 "$MEMORY_URL/projects" 2>/dev/null || echo "[]")
    PROJECT_COUNT=$(echo "$PROJECTS" | jq 'length' 2>/dev/null || echo "0")

    if [ "$PROJECT_COUNT" -gt 0 ]; then
        echo "### 登録済みプロジェクト:"
        echo "$PROJECTS" | jq -r '.[] | "- \(.project_id) (memories: \(.memory_count), decisions: \(.decision_count))"' 2>/dev/null
        echo ""
        echo "設定方法: \`isac init <project-name>\` を実行"
    fi
    echo ""
fi

# コンテキスト取得（Team IDがあればヘッダーに追加）
# URLエンコード（パス部分に使用するため）
ENCODED_PROJECT_ID=$(printf '%s' "$PROJECT_ID" | jq -sRr @uri 2>/dev/null || printf '%s' "$PROJECT_ID" | sed 's/ /%20/g; s/&/%26/g; s/?/%3F/g; s/#/%23/g; s|/|%2F|g')

# POST で取得する（プロンプト全文を URL に載せない）。セッション ID を渡すと自分の暫定の記憶も入り、
# owner を渡すと自分の未完了の todo のうちプロンプトに関係するものが入る。古いサーバー（POST 非対応）なら GET に戻す。
SESSION_ID=$(echo "${INPUT}" | jq -r '.session_id // ""' 2>/dev/null || echo "")
OWNER=$(git config user.email 2>/dev/null || echo "")
# このセッションで注入済みの記憶の ID（手元のファイル。無い・壊れている・セッション ID が危険なら []）。/context が候補から外す
EXCLUDE_IDS=$(isac_injected_ids "${SESSION_ID}" 2>/dev/null || echo "[]")
if ! printf '%s\n' "${EXCLUDE_IDS}" | jq -e 'type == "array"' > /dev/null 2>&1; then EXCLUDE_IDS="[]"; fi
# GET に戻すときに渡すカンマ区切りの形（空なら送らない。古いサーバーは知らない項目を無視する）
EXCLUDE_IDS_CSV=$(printf '%s\n' "${EXCLUDE_IDS}" | jq -r 'join(",")' 2>/dev/null || echo "")
CONTEXT_BODY=$(jq -n \
    --arg query "$QUERY" \
    --argjson exclude_ids "${EXCLUDE_IDS}" \
    --argjson max_tokens "${MAX_TOKENS:-2000}" \
    --arg session_id "$SESSION_ID" \
    --arg owner "$OWNER" \
    '{query: $query[0:20000], max_tokens: $max_tokens}
     + (if $session_id == "" then {} else {session_id: $session_id} end)
     + (if $owner == "" then {} else {owner: $owner} end)
     + (if ($exclude_ids | length) == 0 then {} else {exclude_ids: $exclude_ids} end)' 2>/dev/null || echo "")

CONTEXT=""
if [ -n "$CONTEXT_BODY" ]; then
    if [ -n "$TEAM_ID" ]; then
        CONTEXT=$(isac_curl -s -f --max-time 5 -X POST "$MEMORY_URL/context/$ENCODED_PROJECT_ID" \
            -H "Content-Type: application/json" -H "X-Team-Id: $TEAM_ID" \
            -d "$CONTEXT_BODY" 2>/dev/null || echo "")
    else
        CONTEXT=$(isac_curl -s -f --max-time 5 -X POST "$MEMORY_URL/context/$ENCODED_PROJECT_ID" \
            -H "Content-Type: application/json" \
            -d "$CONTEXT_BODY" 2>/dev/null || echo "")
    fi
fi
if [ -z "$CONTEXT" ]; then
    if [ -n "$TEAM_ID" ]; then
        CONTEXT=$(isac_curl -s --max-time 5 "$MEMORY_URL/context/$ENCODED_PROJECT_ID" \
            --get \
            --data-urlencode "query=$QUERY" \
            --data-urlencode "max_tokens=$MAX_TOKENS" \
            ${EXCLUDE_IDS_CSV:+--data-urlencode "exclude_ids=${EXCLUDE_IDS_CSV}"} \
            -H "X-Team-Id: $TEAM_ID" \
            2>/dev/null || echo "")
    else
        CONTEXT=$(isac_curl -s --max-time 5 "$MEMORY_URL/context/$ENCODED_PROJECT_ID" \
            --get \
            --data-urlencode "query=$QUERY" \
            --data-urlencode "max_tokens=$MAX_TOKENS" \
            ${EXCLUDE_IDS_CSV:+--data-urlencode "exclude_ids=${EXCLUDE_IDS_CSV}"} \
            2>/dev/null || echo "")
    fi
fi

# レスポンスが空または無効な場合はスキップ
if [ -z "$CONTEXT" ] || [ "$CONTEXT" = "null" ] || [ "$CONTEXT" = "{}" ]; then
    isac_log "on-prompt" "SKIP reason=empty_response"
    exit 0
fi

# JSONパースエラーチェック
if ! echo "$CONTEXT" | jq empty 2>/dev/null; then
    isac_log "on-prompt" "SKIP reason=json_error"
    exit 0
fi

# 今回注入する記憶の ID を覚える（次のプロンプトで exclude_ids に渡す。セッション ID が無い・危険なら書かれない）
INJECTED_NOW=$(printf '%s\n' "$CONTEXT" | jq -r '[.global_knowledge[]?, .team_knowledge[]?, .project_decisions[]?, .project_recent[]?, .my_todos[]?] | .[] | .id // empty | strings' 2>/dev/null || true)
if [ -n "$INJECTED_NOW" ]; then
    set -f  # ID に * などがあっても展開しない
    # shellcheck disable=SC2086
    isac_injected_add "${SESSION_ID}" ${INJECTED_NOW} 2>/dev/null || true
    set +f
fi

# 記憶 1 件の表示に使う jq の定義。mark: AI の要約・要確認の印。shown(n): 要約（無ければ本文の先頭 n 文字）。
# 一部だけ見せた記憶（見せた文が本文の全部でない（前後の空白は見ない）・/context が本文を短くした。ID のあるもの）には ID を添える
# （同じセッションでは二度と注入しないので、全文が要るときに読めるように）
JQ_DEFS='def mark: (if .source == "auto-summary" then " （AI要約）" else "" end) + (if .review_flag == "needs_review" then " ⚠️要確認: \(.review_reason // "理由なし")" else "" end);
def base(n): if (.summary // "") != "" then .summary else (.content // "")[0:n] end;
def trim: gsub("^[[:space:]]+|[[:space:]]+$"; "");
def partial(n): ((base(n) | trim) != ((.content // "") | trim) or .abridged != null) and (.id | type) == "string";
def shown(n): base(n) + (if partial(n) then " (id: \(.id))" else "" end);'

# ヘッダー出力（コンテキストがある場合のみ）
HAS_CONTENT="false"

# グローバルナレッジを出力
GLOBAL=$(echo "$CONTEXT" | jq -r "${JQ_DEFS}"' .global_knowledge[]? | "- [\(.importance | tostring | .[0:3])] \(shown(100))\(mark)"' 2>/dev/null)
if [ -n "$GLOBAL" ] && [ "$GLOBAL" != "null" ]; then
    echo ""
    echo "## 🌍 グローバルナレッジ"
    echo "$GLOBAL"
    HAS_CONTENT="true"
fi

# チームナレッジを出力
TEAM=$(echo "$CONTEXT" | jq -r "${JQ_DEFS}"' .team_knowledge[]? | "- [\(.importance | tostring | .[0:3])] \(shown(100))\(mark)"' 2>/dev/null)
if [ -n "$TEAM" ] && [ "$TEAM" != "null" ]; then
    echo ""
    echo "## 👥 チームナレッジ"
    echo "$TEAM"
    HAS_CONTENT="true"
fi

# プロジェクト決定事項を出力
DECISIONS=$(echo "$CONTEXT" | jq -r "${JQ_DEFS}"' .project_decisions[]? | "- [\(.importance | tostring | .[0:3])] \(shown(100))\(mark)"' 2>/dev/null)
if [ -n "$DECISIONS" ] && [ "$DECISIONS" != "null" ]; then
    echo ""
    echo "## 📋 プロジェクト決定事項"
    echo "$DECISIONS"
    HAS_CONTENT="true"
fi

# 最近の作業を出力
RECENT=$(echo "$CONTEXT" | jq -r "${JQ_DEFS}"' .project_recent[]? | "- \(shown(80)) (\(.created_by // "unknown"))\(mark)"' 2>/dev/null)
if [ -n "$RECENT" ] && [ "$RECENT" != "null" ]; then
    echo ""
    echo "## 📝 最近の関連作業"
    echo "$RECENT"
    HAS_CONTENT="true"
fi

# 自分の未完了のタスク（プロンプトに関係するもの）を出力
MY_TODOS=$(echo "$CONTEXT" | jq -r "${JQ_DEFS}"' .my_todos[]? | "- \(shown(100))\(mark)"' 2>/dev/null)
if [ -n "$MY_TODOS" ] && [ "$MY_TODOS" != "null" ]; then
    echo ""
    echo "## ✅ 関連する自分の未完了タスク"
    echo "$MY_TODOS"
    HAS_CONTENT="true"
fi

# 一部だけ見せた記憶があれば、全文の読み方を添える
if echo "$CONTEXT" | jq -e "${JQ_DEFS}"' [(.global_knowledge[]?, .team_knowledge[]?, .project_decisions[]?, .my_todos[]? | partial(100)), (.project_recent[]? | partial(80))] | any' > /dev/null 2>&1; then
    echo ""
    echo "（(id: …) を添えた記憶は一部だけを見せている。同じセッションでは二度と注入しないので、全文が要るときは isac-curl \"${MEMORY_URL}/memory/{id}\" で読む）"
fi

# 「要確認」の印が付いた記憶があれば、確認のしかたを添える（その話題で作業する人が、ついでに判断する）
if echo "$CONTEXT" | jq -e '[.global_knowledge[]?, .team_knowledge[]?, .project_decisions[]?, .project_recent[]?, .my_todos[]?] | any(.review_flag == "needs_review")' > /dev/null 2>&1; then
    echo ""
    echo "（⚠️要確認 の記憶は、今のコードと照らして判断すること。問題なければ PATCH /memory/{id} で review_flag を null に、古ければ廃止する。作業中に古い・誤りと気づいた記憶は POST /memory/{id}/feedback で報告する）"
fi

# トークン使用量とプロジェクト情報をログ（stderr）
TOKENS=$(echo "$CONTEXT" | jq -r '.total_tokens // 0' 2>/dev/null)
if [ "$TOKENS" != "0" ] && [ "$TOKENS" != "null" ]; then
    TEAM_INFO=""
    if [ -n "$TEAM_ID" ]; then
        TEAM_INFO=", team=$TEAM_ID"
    fi
    echo "" >&2
    echo "[ISAC Memory: project=$PROJECT_ID ($PROJECT_SOURCE)$TEAM_INFO, ${TOKENS} tokens]" >&2
fi

isac_log "on-prompt" "OK project=$PROJECT_ID tokens=${TOKENS:-0} query_len=${#QUERY}"
