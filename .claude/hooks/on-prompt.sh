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
# 見せた記憶の索引と報告の状態を覚える共通関数（_memory_report.sh）と、注入の形を決める isac_context_mode。無ければ
# （isac update のあと isac init をまだ流していない古いインストール）要約の注入（summary）で動き、報告の状態に触れない
if [ -f "${_ISAC_HOOK_DIR}/_memory_report.sh" ]; then
    source "${_ISAC_HOOK_DIR}/_memory_report.sh"
elif [ -f "${ISAC_GLOBAL_DIR:-$HOME/.isac}/hooks/_memory_report.sh" ]; then
    source "${ISAC_GLOBAL_DIR:-$HOME/.isac}/hooks/_memory_report.sh"
else
    isac_context_mode() { ISAC_CONTEXT_MODE_RESOLVED="summary"; ISAC_CONTEXT_MODE_REASON="no_memory_report_lib"; }
    isac_report_new_turn() { return 0; }
    isac_report_save_turn() { return 0; }
    isac_report_save_reasons() { return 0; }
    isac_report_clear_latest() { return 0; }
    isac_report_latest() { return 1; }
    isac_report_read() { return 1; }
    isac_report_finalize() { return 0; }
fi
source "${SCRIPT_DIR}/_log.sh"

# グローバル設定からMemory URLを取得
if [ -z "${MEMORY_SERVICE_URL:-}" ] && [ -f "${ISAC_GLOBAL_DIR}/config.yaml" ]; then
    CONFIGURED_URL=$(grep -E "^memory_service_url:" "${ISAC_GLOBAL_DIR}/config.yaml" 2>/dev/null | sed 's/memory_service_url:[[:space:]]*//' | sed 's/[[:space:]]\{1,\}#.*$//; s/[[:space:]]*$//' | tr -d '"' || true)
    if [ -n "$CONFIGURED_URL" ]; then
        MEMORY_URL="$CONFIGURED_URL"
    fi
fi

# 注入の形（context_mode）: index（見出し＋ID の索引）か summary（要約の注入）。isac_context_mode（_memory_report.sh）が決める:
# 環境変数 ISAC_CONTEXT_MODE → config.yaml の context_mode の順に読み、summary ならいつも summary。それ以外は、プロジェクトが
# 索引の用意（Stop のフックの登録と isac-memory-report の許可。isac init が書く）をしているときだけ index、無ければ summary
isac_context_mode
CONTEXT_MODE="${ISAC_CONTEXT_MODE_RESOLVED:-summary}"
if [ "$CONTEXT_MODE" != "index" ]; then
    CONTEXT_MODE="summary"
    if [ "${ISAC_CONTEXT_MODE_REASON:-}" != "configured" ]; then
        isac_log "on-prompt" "MODE summary reason=${ISAC_CONTEXT_MODE_REASON:-unknown}"
    fi
fi

# 前の発言の印が確定していなければ（Esc で止めた・Stop が来なかった）、報告があるときだけ Stop のフックと同じように確定する
# （reported のまま・止めた印なら forced）。報告が無ければ確定しない（missing も .done も書かない）: UserPromptSubmit は、
# Claude がまだ前の発言の作業をしている間に、待たせた発言で来ることもあり、そこで missing にすると、まだ書けた報告を
# 取りこぼすため。確定しなかった印にも、後から isac-memory-report で報告を書ける（最新でなくてもよい）。
# そのうえで前の発言の印を消す（この発言で索引を見せたときだけ、後で新しい印を書く）。索引を見せない発言（空のプロンプト・
# Memory Service が落ちている・一致なし・summary）で、Stop のフックが前の発言の印を照らさないように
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
        "$ISAC_BIN" status 2>/dev/null | sed 's/\x1b\[[0-9;]*m//g' || true
        echo '```'
        echo ""
    fi
    # 索引（index）では、isac status の発言に記憶の索引を出さない（報告も求めない）。出力をそのまま表示する指示と、
    # 「報告を呼ぶまで返答しない」の鉄則がぶつからないように。記憶の話ではない CLI の発言なので、索引で失うものも無い
    if [ "$CONTEXT_MODE" = "index" ]; then
        isac_log "on-prompt" "SKIP reason=isac_status mode=index"
        exit 0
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
# 索引のときだけ debug で、選んだ理由（点数・一致した語）も返してもらう（手元に控えて、後で記憶の使われ方の記録に付ける）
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
     + (if $mode == "index" then {debug: true} else {} end)' 2>/dev/null || echo "")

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

# 記憶 1 件の表示に使う jq の定義。mark: AI の要約・要確認の印。shown(n): 要約（無ければ本文の先頭 n 文字）。
# 一部だけ見せた記憶（見せた文が本文の全部でない（前後の空白は見ない）・/context が本文を短くした。ID のあるもの）には ID を添える
# （同じセッションでは二度と注入しないので、全文が要るときに読めるように）
JQ_DEFS='def mark: (if .source == "auto-summary" then " （AI要約）" else "" end) + (if .review_flag == "needs_review" then " ⚠️要確認: \(.review_reason // "理由なし")" else "" end);
def base(n): if (.summary // "") != "" then .summary else (.content // "")[0:n] end;
def trim: gsub("^[[:space:]]+|[[:space:]]+$"; "");
def partial(n): ((base(n) | trim) != ((.content // "") | trim) or .abridged != null) and (.id | type) == "string";
def shown(n): base(n) + (if partial(n) then " (id: \(.id))" else "" end);'

# 索引の注入（context_mode が index）。/context が選んだ記憶を「見出し＋ID」で見せ、どれを使ったかの報告を求める
# （docs/superpowers/specs/2026-12-09-memory-usage-tracking-design.md「1. 索引の注入」）。todo は索引に入れず、今の節で全文を見せる
if [ "$CONTEXT_MODE" = "index" ]; then
    # todo は全文を見せるので、今までどおり注入の覚え書きに足す。索引の記憶は、全文を読んだと報告されたとき（Stop のフック）に足す
    TODO_IDS=$(printf '%s\n' "$CONTEXT" | jq -r '.my_todos[]? | .id // empty | strings' 2>/dev/null || true)
    if [ -n "$TODO_IDS" ]; then
        set -f  # ID に * などがあっても展開しない
        # shellcheck disable=SC2086
        isac_injected_add "${SESSION_ID}" ${TODO_IDS} 2>/dev/null || true
        set +f
    fi

    # 索引に載せる記憶（今の層の順。報告で名指せる形の ID のものだけ、重複を除く）。見出しが無ければ、要約（無ければ本文）の
    # 前後の空白と改行を除いた先頭 80 文字に（見出しなし）を添える。中の改行は空白にして 1 行に保つ
    JQ_INDEX="${JQ_DEFS}"'
def oneline: gsub("[\r\n]+"; " ") | trim;
def title: if ((.headline // "") | type) == "string" and ((.headline // "") | oneline) != "" then (.headline | oneline)
    else ((if ((.summary // "") | type) == "string" and ((.summary // "") | trim) != "" then .summary else (.content // "") end) | tostring | oneline | .[0:80]) + "（見出しなし）" end;
[.global_knowledge[]?, .team_knowledge[]?, .project_decisions[]?, .project_recent[]?]
| map(select((.id | type) == "string" and (.id | test("^[A-Za-z0-9_-]{1,128}$"))))
| reduce .[] as $m ([]; if any(.[]; .id == $m.id) then . else . + [$m] end)'
    # mark（要確認の理由）も改行を空白にして、索引の 1 件を 1 行に保つ（先頭の空白は残す）
    INDEX_LINES=$(printf '%s\n' "$CONTEXT" | jq -r "${JQ_INDEX}"' | .[] | "- \(title) (id: \(.id))\(mark | gsub("[\r\n]+"; " "))"' 2>/dev/null || true)
    INDEX_IDS=$(printf '%s\n' "$CONTEXT" | jq -r "${JQ_INDEX}"' | .[] | .id' 2>/dev/null || true)

    # ターンの印を作り、見せた ID を手元に覚える。セッション ID が無い・危険なら、Stop のフックで照らせないので報告を求めない
    TURN=""
    REPORT_OK="false"
    # 記憶を読んだ接続先を turns/<印>.json に書く（isac_report_save_turn が使う）
    # shellcheck disable=SC2034
    ISAC_REPORT_MEMORY_URL="$MEMORY_URL"
    if [ -n "$INDEX_IDS" ] && [[ "$SESSION_ID" =~ ^[A-Za-z0-9_-]{1,128}$ ]]; then
        # 作った印がほかの発言の印とぶつかったら（save_turn が 1 を返す）、作り直す（3 回まで）
        for _ISAC_TRY in 1 2 3; do
            TURN=$(isac_report_new_turn 2>/dev/null || true)
            [[ "$TURN" =~ ^[0-9a-f]{8}$ ]] || { TURN=""; break; }
            set -f
            # shellcheck disable=SC2086
            if isac_report_save_turn "${SESSION_ID}" "${TURN}" "${PROJECT_ID}" ${INDEX_IDS} 2>/dev/null; then
                set +f
                break
            fi
            set +f
            TURN=""
        done
        # 書けたときだけ報告を求める（書けないまま求めると、コマンドが「知らない印」と断る）
        if [ -n "$TURN" ] && [ "$(isac_report_latest "${SESSION_ID}" 2>/dev/null || true)" = "$TURN" ]; then
            REPORT_OK="true"
            if [ "${ISAC_SKIP_USAGE_SEND:-}" = "1" ]; then
                # 送信を止めているプロジェクトの発言は、ほかのプロジェクトのセッションの送信役にも送らせない（状態の置き場は共通）
                ( umask 077; : > "$(isac_report_dir)/turns/${TURN}.rejected" ) 2>/dev/null || true
            else
                # 索引に出た理由を控える。matched_terms が無ければ（GET に戻した・debug の無い古いサーバー）書かない。
                # 100 文字を超える語は落とす（記録の API の上限）
                REASONS=$(printf '%s\n' "$CONTEXT" | jq -c '
[(["global_knowledge", "team_knowledge", "project_decisions", "project_recent"][]) as $l | .[$l][]? | . + {_layer: $l}]
| map(select((.id | type) == "string" and (.id | test("^[A-Za-z0-9_-]{1,128}$")) and (.matched_terms | type) == "array"))
| reduce .[] as $m ({}; if has($m.id) then . else . + {($m.id): {layer: $m._layer, score: $m.score, weight: $m.weight,
    terms: [$m.matched_terms[] | strings | select(length <= 100)]}} end)
| if . == {} then empty else . end' 2>/dev/null || true)
                if [ -n "$REASONS" ]; then
                    printf '%s\n' "$REASONS" | isac_report_save_reasons "$TURN" 2>/dev/null || true
                fi
            fi
        fi
    fi

    if [ -n "$INDEX_LINES" ]; then
        echo ""
        echo "## 📇 記憶の索引"
        echo "$INDEX_LINES"
        echo ""
        if [ "$REPORT_OK" = "true" ]; then
            echo '```'
            echo "索引を確かめて isac-memory-report を呼ぶまで、返答も作業も始めない"
            echo '```'
            # 印を付けた URL で読むと、読んだことがサーバーに残る。送信を止めているときは付けない
            if [ "${ISAC_SKIP_USAGE_SEND:-}" = "1" ]; then
                echo "要る記憶は全文を読む: isac-curl \"${MEMORY_URL}/memory/{id}\""
            else
                echo "要る記憶は全文を読む: isac-curl \"${MEMORY_URL}/memory/{id}?turn=${TURN}\""
            fi
            echo "報告: isac-memory-report --turn ${TURN} use <ID>… skip <ID>… unread <ID>…"
            echo "（use=読んで使った・skip=読んだが使わなかった・unread=見出しだけで外した。索引の ID はすべてどれかに入れる）"
        else
            echo "要る記憶は全文を読む: isac-curl \"${MEMORY_URL}/memory/{id}\""
        fi
    fi

    # 自分の未完了のタスク（プロンプトに関係するもの）は、今までどおり全文で出す
    MY_TODOS=$(printf '%s\n' "$CONTEXT" | jq -r "${JQ_DEFS}"' .my_todos[]? | "- \(shown(100))\(mark)"' 2>/dev/null || true)
    if [ -n "$MY_TODOS" ] && [ "$MY_TODOS" != "null" ]; then
        echo ""
        echo "## ✅ 関連する自分の未完了タスク"
        echo "$MY_TODOS"
        # 一部だけ見せた todo があり、索引の読み方を出していなければ、全文の読み方を添える
        if [ -z "$INDEX_LINES" ] && printf '%s\n' "$CONTEXT" | jq -e "${JQ_DEFS}"' [.my_todos[]? | partial(100)] | any' > /dev/null 2>&1; then
            echo ""
            echo "（(id: …) を添えた記憶は一部だけを見せている。全文が要るときは isac-curl \"${MEMORY_URL}/memory/{id}\" で読む）"
        fi
    fi

    # 「要確認」の印が付いた記憶があれば、確認のしかたを添える（要約の注入と同じ）
    if printf '%s\n' "$CONTEXT" | jq -e '[.global_knowledge[]?, .team_knowledge[]?, .project_decisions[]?, .project_recent[]?, .my_todos[]?] | any(.review_flag == "needs_review")' > /dev/null 2>&1; then
        echo ""
        echo "（⚠️要確認 の記憶は、今のコードと照らして判断すること。問題なければ PATCH /memory/{id} で review_flag を null に、古ければ廃止する。作業中に古い・誤りと気づいた記憶は POST /memory/{id}/feedback で報告する）"
    fi

    # トークン使用量とプロジェクト情報をログ（stderr。要約の注入と同じ）
    TOKENS=$(printf '%s\n' "$CONTEXT" | jq -r '.total_tokens // 0' 2>/dev/null || echo "0")
    if [ "$TOKENS" != "0" ] && [ "$TOKENS" != "null" ]; then
        echo "" >&2
        echo "[ISAC Memory: project=$PROJECT_ID ($PROJECT_SOURCE)${TEAM_ID:+, team=$TEAM_ID}, ${TOKENS} tokens, mode=index]" >&2
    fi

    INDEX_COUNT=$(printf '%s\n' "$INDEX_IDS" | grep -c . || true)
    isac_log "on-prompt" "OK mode=index project=$PROJECT_ID index=${INDEX_COUNT:-0} report=${REPORT_OK} query_len=${#QUERY}"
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
