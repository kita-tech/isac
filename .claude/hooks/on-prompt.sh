#!/bin/bash
# on-prompt.sh
# プロンプト送信時の記憶の案内。context_mode が index なら、発言の印と isac-memory-report find の呼び方を出し（記憶は Claude が場面で引く。
# docs/superpowers/specs/2026-12-11-memory-scene-selection-design.md）、summary なら Memory Service から関連記憶を取得して出す
#
# 使用方法: prompt_submit hookとして設定
# トークン予算: 2000 tokens (設定可能)

# 自動要約のワーカーが動かす claude -p の中では何もしない（再帰と、要約用のセッションへの注入・記録を防ぐ）
[ "${ISAC_AUTO_SUMMARY_WORKER:-}" = "1" ] && exit 0

set -e

# stdin JSON から prompt を取得（公式 hooks 仕様）
INPUT=$(cat)
ISAC_GLOBAL_DIR="${ISAC_GLOBAL_DIR:-$HOME/.isac}"
_isac_event=UserPromptSubmit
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

QUERY=$(echo "$INPUT" | jq -r '.prompt // ""' 2>/dev/null || echo "")

# 環境変数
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
# 発言の印と報告の状態を覚える共通関数（_memory_report.sh）と、注入の形を決める isac_context_mode。無ければ
# （isac update のあと isac init をまだ流していない古いインストール）要約の注入（summary）で動き、報告の状態に触れない
if [ -f "${_ISAC_HOOK_DIR}/_memory_report.sh" ]; then
    source "${_ISAC_HOOK_DIR}/_memory_report.sh"
elif [ -f "${ISAC_GLOBAL_DIR:-$HOME/.isac}/hooks/_memory_report.sh" ]; then
    source "${ISAC_GLOBAL_DIR:-$HOME/.isac}/hooks/_memory_report.sh"
else
    isac_context_mode() { ISAC_CONTEXT_MODE_RESOLVED="summary"; ISAC_CONTEXT_MODE_REASON="no_memory_report_lib"; }
    isac_report_new_turn() { return 0; }
    isac_report_save_turn() { return 0; }
    isac_report_clear_latest() { return 0; }
    isac_report_latest() { return 1; }
    isac_report_read() { return 1; }
    isac_report_finalize() { return 0; }
fi
# 古い _memory_report.sh には無い（添えないだけで、ほかは同じに動く）
declare -F isac_report_review_howto > /dev/null || isac_report_review_howto() { return 0; }
source "${SCRIPT_DIR}/_log.sh"

# グローバル設定からMemory URLを取得
if [ -z "${MEMORY_SERVICE_URL:-}" ] && [ -f "${ISAC_GLOBAL_DIR}/config.yaml" ]; then
    CONFIGURED_URL=$(grep -E "^memory_service_url:" "${ISAC_GLOBAL_DIR}/config.yaml" 2>/dev/null | sed 's/memory_service_url:[[:space:]]*//' | sed 's/[[:space:]]\{1,\}#.*$//; s/[[:space:]]*$//' | tr -d '"' || true)
    if [ -n "$CONFIGURED_URL" ]; then
        MEMORY_URL="$CONFIGURED_URL"
    fi
fi

# 注入の形（context_mode）: index（場面で引かせる案内）か summary（要約の注入）。isac_context_mode（_memory_report.sh）が決める:
# 環境変数 ISAC_CONTEXT_MODE → config.yaml の context_mode の順に読み、summary ならいつも summary。それ以外は、プロジェクトが
# 索引の用意（Stop のフックの登録と isac-memory-report の許可。isac init が書く）をしているときだけ index、無ければ summary
isac_context_mode
CONTEXT_MODE="${ISAC_CONTEXT_MODE_RESOLVED:-summary}"
# find の関数が無い古い _memory_report.sh では、find で引く印を作れないので summary にする
if [ "$CONTEXT_MODE" = "index" ] && ! declare -F isac_report_is_find > /dev/null; then
    CONTEXT_MODE="summary"
    ISAC_CONTEXT_MODE_REASON="old_memory_report_lib"
fi
if [ "$CONTEXT_MODE" != "index" ]; then
    CONTEXT_MODE="summary"
    if [ "${ISAC_CONTEXT_MODE_REASON:-}" != "configured" ]; then
        isac_log "on-prompt" "MODE summary reason=${ISAC_CONTEXT_MODE_REASON:-unknown}"
    fi
fi

# 背景の通知（人の発言ではない）では何も出さない。前の発言の印を確定・消去する前に見る: 作業中に通知が来ても、その作業の印が残り、
# Stop のフックで報告を確かめられるように
if [ "$CONTEXT_MODE" = "index" ]; then
    case "${QUERY#"${QUERY%%[![:space:]]*}"}" in
        "<task-notification>"*|"Another Claude session sent a message"*)
            isac_log "on-prompt" "SKIP reason=notification"
            exit 0 ;;
    esac
fi

# 前の発言の印が確定していなければ（Esc で止めた・Stop が来なかった）、報告があるときだけ Stop のフックと同じように確定する
# （reported のまま・止めた印なら forced）。報告が無ければ確定しない（missing も .done も書かない）: UserPromptSubmit は、
# Claude がまだ前の発言の作業をしている間に、待たせた発言で来ることもあり、そこで missing にすると、まだ書けた報告を
# 取りこぼすため。確定しなかった印にも、後から isac-memory-report で報告を書ける（最新でなくてもよい）。
# そのうえで前の発言の印を消す（この発言で案内を出すときだけ、後で新しい印を書く）。案内を出さない発言（空のプロンプト・
# Memory Service が落ちている・isac status・summary）で、Stop のフックが前の発言の印を照らさないように
REPORT_SID=$(printf '%s\n' "$INPUT" | jq -r '.session_id // ""' 2>/dev/null || echo "")
if PREV_TURN=$(isac_report_latest "${REPORT_SID}" 2>/dev/null) \
    && [ -n "$(isac_report_read "${PREV_TURN}" 2>/dev/null || true)" ]; then
    isac_report_finalize "${REPORT_SID}" "${PREV_TURN}" 2>/dev/null || true
fi
isac_report_clear_latest "${REPORT_SID}" 2>/dev/null || true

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
        ISAC_INTERNAL_LEGACY_STATUS=1 "$ISAC_BIN" status 2>/dev/null | sed 's/\x1b\[[0-9;]*m//g' || true
        echo '```'
        echo ""
    fi
    # index では、isac status の発言で案内を出さない（報告も求めない）。出力をそのまま表示する指示と、
    # 「報告するまで返答しない」の鉄則がぶつからないように。記憶の話ではない CLI の発言なので、失うものも無い
    if [ "$CONTEXT_MODE" = "index" ]; then
        isac_log "on-prompt" "SKIP reason=isac_status mode=index"
        exit 0
    fi
fi

# Memory Serviceが起動していない場合はスキップ
# （つながったまま応答しないときも、フックの 5 秒に収まるように打ち切る）
if ! isac_curl -s --connect-timeout 1 --max-time 1.5 "$MEMORY_URL/health" > /dev/null 2>&1; then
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
# index では todo を取るためだけに呼ぶので、返った記憶をアクセスに数えさせない（record_access: false）
CONTEXT_BODY=$(jq -n \
    --arg mode "$CONTEXT_MODE" \
    --arg query "$QUERY" \
    --argjson exclude_ids "${EXCLUDE_IDS}" \
    --argjson max_tokens "${MAX_TOKENS:-2000}" \
    --arg session_id "$SESSION_ID" \
    --arg owner "$OWNER" \
    '{query: $query[0:20000], max_tokens: $max_tokens}
     + (if $session_id == "" then {} else {session_id: $session_id} end)
     + (if $owner == "" then {} else {owner: $owner} end)
     + (if ($exclude_ids | length) == 0 then {} else {exclude_ids: $exclude_ids} end)
     + (if $mode == "index" then {record_access: false} else {} end)' 2>/dev/null || echo "")

# index で /context の応答が無くても、案内は出せる。フック全体が 5 秒に収まるように短く待ち、GET でも呼び直さない
CONTEXT_WAIT=5
if [ "$CONTEXT_MODE" = "index" ]; then CONTEXT_WAIT=3; fi
CONTEXT=""
if [ -n "$CONTEXT_BODY" ]; then
    if [ -n "$TEAM_ID" ]; then
        CONTEXT=$(isac_curl -s -f --max-time "$CONTEXT_WAIT" -X POST "$MEMORY_URL/context/$ENCODED_PROJECT_ID" \
            -H "Content-Type: application/json" -H "X-Team-Id: $TEAM_ID" \
            -d "$CONTEXT_BODY" 2>/dev/null || echo "")
    else
        CONTEXT=$(isac_curl -s -f --max-time "$CONTEXT_WAIT" -X POST "$MEMORY_URL/context/$ENCODED_PROJECT_ID" \
            -H "Content-Type: application/json" \
            -d "$CONTEXT_BODY" 2>/dev/null || echo "")
    fi
fi
if [ -z "$CONTEXT" ] && [ "$CONTEXT_MODE" != "index" ]; then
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

# 記憶 1 件の表示に使う jq の定義。mark: AI の要約・要確認の印。shown(n): 要約（無ければ本文の先頭 n 文字）。
# 一部だけ見せた記憶（見せた文が本文の全部でない（前後の空白は見ない）・/context が本文を短くした。ID のあるもの）には ID を添える
# （同じセッションでは二度と注入しないので、全文が要るときに読めるように）
JQ_DEFS='def mark: (if .source == "auto-summary" then " （AI要約）" else "" end) + (if .review_flag == "needs_review" then " ⚠️要確認: \(.review_reason // "理由なし")" else "" end);
def base(n): if (.summary // "") != "" then .summary else (.content // "")[0:n] end;
def trim: gsub("^[[:space:]]+|[[:space:]]+$"; "");
def partial(n): ((base(n) | trim) != ((.content // "") | trim) or .abridged != null) and (.id | type) == "string";
def shown(n): base(n) + (if partial(n) then " (id: \(.id))" else "" end);'

# 案内（context_mode が index）。発言の印と isac-memory-report find の呼び方だけを出し、記憶は Claude が場面で引く
# （docs/superpowers/specs/2026-12-11-memory-scene-selection-design.md「4. フック」）。関係する自分の未完了の todo は全文で出す
if [ "$CONTEXT_MODE" = "index" ]; then
    if ! printf '%s\n' "$CONTEXT" | jq -e 'type == "object"' > /dev/null 2>&1; then CONTEXT="{}"; fi

    # 印を作る。見せた ID は空のまま覚え、find の後に足す。セッション ID が無い・危険なら、Stop のフックで照らせないので何も求めない
    TURN=""
    if [[ "$SESSION_ID" =~ ^[A-Za-z0-9_-]{1,128}$ ]]; then
        # 作った印がほかの発言の印とぶつかったら（save_turn が 1 を返す）、作り直す（3 回まで）
        for _ISAC_TRY in 1 2 3; do
            TURN=$(isac_report_new_turn 2>/dev/null || true)
            [[ "$TURN" =~ ^[0-9a-f]{8}$ ]] || { TURN=""; break; }
            # 接続先（find が使い、報告をほかの接続先に送らないためにも使う）も turns/<印>.json に書く
            if ISAC_REPORT_FIND=1 ISAC_REPORT_MEMORY_URL="$MEMORY_URL" \
                isac_report_save_turn "${SESSION_ID}" "${TURN}" "${PROJECT_ID}" 2>/dev/null; then
                break
            fi
            TURN=""
        done
    fi
    # 書けたときだけ求める（書けないまま求めると、コマンドが「知らない印」と断る）
    if [ -n "$TURN" ] && [ "$(isac_report_latest "${SESSION_ID}" 2>/dev/null || true)" = "$TURN" ]; then
        if [ "${ISAC_SKIP_USAGE_SEND:-}" = "1" ]; then
            # 送信を止めているプロジェクトの発言は、ほかのプロジェクトのセッションの送信役にも送らせない（状態の置き場は共通）
            ( umask 077; : > "$(isac_report_dir)/turns/${TURN}.rejected" ) 2>/dev/null || true
        fi
        echo ""
        echo "## 📇 記憶（この発言の印: ${TURN}）"
        echo '```'
        echo "場面を選んで記憶の見出しを出し、どれを読んだかを報告するまで、返答も作業も始めない"
        echo '```'
        isac_report_find_usage "$TURN"
    else
        TURN=""
    fi

    # 自分の未完了のタスク（プロンプトに関係するもの）。全文を見せるので、注入の覚え書きに足す
    MY_TODOS=$(printf '%s\n' "$CONTEXT" | jq -r "${JQ_DEFS}"' .my_todos[]? | "- \(shown(100))\(mark)"' 2>/dev/null || true)
    if [ -n "$MY_TODOS" ]; then
        TODO_IDS=$(printf '%s\n' "$CONTEXT" | jq -r '.my_todos[]? | .id // empty | strings' 2>/dev/null || true)
        set -f  # ID に * などがあっても展開しない
        # shellcheck disable=SC2086
        isac_injected_add "${SESSION_ID}" ${TODO_IDS} 2>/dev/null || true
        set +f
        echo ""
        echo "## ✅ 関連する自分の未完了タスク"
        echo "$MY_TODOS"
        # 一部だけ見せた todo があれば、全文の読み方を添える
        if printf '%s\n' "$CONTEXT" | jq -e "${JQ_DEFS}"' [.my_todos[]? | partial(100)] | any' > /dev/null 2>&1; then
            echo ""
            echo "（(id: …) を添えた記憶は一部だけを見せている。全文が要るときは isac-curl \"${MEMORY_URL}/memory/{id}\" で読む）"
        fi
        if printf '%s\n' "$CONTEXT" | jq -e '[.my_todos[]?] | any(.review_flag == "needs_review")' > /dev/null 2>&1; then
            echo ""
            isac_report_review_howto
        fi
    fi

    isac_log "on-prompt" "OK mode=index project=$PROJECT_ID turn=${TURN:-none} query_len=${#QUERY}"
    exit 0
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
    isac_report_review_howto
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
