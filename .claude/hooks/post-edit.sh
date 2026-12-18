#!/bin/bash
# post-edit.sh
# ファイル編集後に作業履歴をMemory Serviceに保存
#
# 使用方法: post_tool_execution hookとして設定（Edit/Write matcher）

# 自動要約のワーカーが動かす claude -p の中では何もしない（再帰と、要約用のセッションへの注入・記録を防ぐ）
[ "${ISAC_AUTO_SUMMARY_WORKER:-}" = "1" ] && exit 0

set -e

# stdin JSON から file_path を取得（公式 hooks 仕様）
INPUT=$(cat)
ISAC_GLOBAL_DIR="${ISAC_GLOBAL_DIR:-$HOME/.isac}"
_isac_event=PostToolUse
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

FILE_PATH=$(echo "$INPUT" | jq -r '.tool_input.file_path // ""' 2>/dev/null || echo "")
SESSION_ID=$(echo "$INPUT" | jq -r '.session_id // ""' 2>/dev/null || echo "")

# 環境変数
MEMORY_URL="${MEMORY_SERVICE_URL:-http://localhost:8100}"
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
source "${SCRIPT_DIR}/_log.sh"

# 自動要約を有効にしているときは、編集の記録を保存しない（作業の中身は自動要約が書くので、役目が重なる）
AUTO_SUMMARY=$(grep -E "^auto_summary_enabled:" "${ISAC_GLOBAL_DIR}/config.yaml" 2>/dev/null | sed 's/auto_summary_enabled:[[:space:]]*//' | sed 's/[[:space:]]\{1,\}#.*$//; s/[[:space:]]*$//' | tr -d '"'"'" || true)
case "${ISAC_AUTO_SUMMARY:-$AUTO_SUMMARY}" in
    1|true|yes) exit 0 ;;
esac

# グローバル設定からMemory URLを取得
if [ -z "${MEMORY_SERVICE_URL:-}" ] && [ -f "${ISAC_GLOBAL_DIR}/config.yaml" ]; then
    CONFIGURED_URL=$(grep -E "^memory_service_url:" "${ISAC_GLOBAL_DIR}/config.yaml" 2>/dev/null | sed 's/memory_service_url:[[:space:]]*//' | sed 's/[[:space:]]\{1,\}#.*$//; s/[[:space:]]*$//' | tr -d '"' || true)
    if [ -n "$CONFIGURED_URL" ]; then
        MEMORY_URL="$CONFIGURED_URL"
    fi
fi

# ファイルパスが空の場合はスキップ
if [ -z "$FILE_PATH" ]; then
    isac_log "post-edit" "SKIP reason=empty_path"
    exit 0
fi

# Memory Serviceが起動していない場合はスキップ
if ! isac_curl -s --connect-timeout 1 "$MEMORY_URL/health" > /dev/null 2>&1; then
    isac_log "post-edit" "SKIP reason=memory_down"
    exit 0
fi

# プロジェクトIDとTeam IDを解決
if [ -f "$SCRIPT_DIR/resolve-project.sh" ]; then
    RESOLVE_RESULT=$(bash "$SCRIPT_DIR/resolve-project.sh" 2>/dev/null || echo '{"project_id":"default","source":"default","team_id":""}')
    PROJECT_ID=$(echo "$RESOLVE_RESULT" | jq -r '.project_id // "default"' 2>/dev/null || echo "default")
    TEAM_ID=$(echo "$RESOLVE_RESULT" | jq -r '.team_id // ""' 2>/dev/null || echo "")
else
    PROJECT_ID="default"
    TEAM_ID=""
fi

# ファイル名と拡張子を取得
FILENAME=$(basename "$FILE_PATH")
EXTENSION="${FILENAME##*.}"
DIRNAME=$(dirname "$FILE_PATH")

# 機密ファイルのスキップ（.env, credentials, secrets等）
case "$FILENAME" in
    .env|.env.*|*.pem|*.key|credentials.*|secrets.*|*secret*|*credential*)
        # 機密ファイルは記録しない
        isac_log "post-edit" "SKIP reason=sensitive file=$FILENAME"
        exit 0
        ;;
esac

# 要約を生成
SUMMARY="ファイル編集: $FILENAME"

# ファイルタイプに応じた追加情報
case "$EXTENSION" in
    py)
        SUMMARY="Python: $FILENAME を編集"
        ;;
    js|ts|tsx|jsx)
        SUMMARY="JavaScript/TypeScript: $FILENAME を編集"
        ;;
    php)
        SUMMARY="PHP: $FILENAME を編集"
        ;;
    md)
        SUMMARY="ドキュメント: $FILENAME を編集"
        ;;
    yaml|yml)
        SUMMARY="設定: $FILENAME を編集"
        ;;
    json)
        SUMMARY="JSON: $FILENAME を編集"
        ;;
    sh)
        SUMMARY="シェルスクリプト: $FILENAME を編集"
        ;;
    go)
        SUMMARY="Go: $FILENAME を編集"
        ;;
    rs)
        SUMMARY="Rust: $FILENAME を編集"
        ;;
    rb)
        SUMMARY="Ruby: $FILENAME を編集"
        ;;
    java)
        SUMMARY="Java: $FILENAME を編集"
        ;;
    swift)
        SUMMARY="Swift: $FILENAME を編集"
        ;;
    kt|kts)
        SUMMARY="Kotlin: $FILENAME を編集"
        ;;
    c|h)
        SUMMARY="C: $FILENAME を編集"
        ;;
    cpp|hpp|cc|cxx)
        SUMMARY="C++: $FILENAME を編集"
        ;;
    css|scss|sass|less)
        SUMMARY="スタイル: $FILENAME を編集"
        ;;
    html|htm)
        SUMMARY="HTML: $FILENAME を編集"
        ;;
    sql)
        SUMMARY="SQL: $FILENAME を編集"
        ;;
    dockerfile|Dockerfile)
        SUMMARY="Docker: $FILENAME を編集"
        ;;
esac

# 機密情報フィルター（ファイルパスに機密情報が含まれていないかチェック）
if [ -f "$SCRIPT_DIR/sensitive-filter.sh" ]; then
    # フィルターが失敗した・結果を読めないときは保存しない（原文のパスを残さない。終了 0 で作業は止めない）
    FILTER_RESULT=$(printf '%s\n' "$FILE_PATH" | bash "$SCRIPT_DIR/sensitive-filter.sh" 2>/dev/null) || exit 0
    case "$(printf '%s\n' "$FILTER_RESULT" | jq -r '.is_sensitive' 2>/dev/null)" in
        true) FILE_PATH=$(printf '%s\n' "$FILTER_RESULT" | jq -er '.filtered' 2>/dev/null) || exit 0 ;;
        false) ;;
        *) exit 0 ;;
    esac
fi

# ユーザー情報取得（git configから）
USER_ID=$(git config user.email 2>/dev/null || echo "${USER:-unknown}")

# カテゴリとタグを自動推定
AUTO_CATEGORY="other"
AUTO_TAGS="[]"

# ファイルパスとディレクトリからカテゴリを推定
case "$DIRNAME" in
    *test*|*tests*|*spec*|*__tests__*)
        AUTO_CATEGORY="test"
        ;;
    *doc*|*docs*|*documentation*)
        AUTO_CATEGORY="docs"
        ;;
    *component*|*components*|*ui*|*view*|*views*|*pages*)
        AUTO_CATEGORY="ui"
        ;;
    *api*|*routes*|*endpoint*|*handlers*)
        AUTO_CATEGORY="api"
        ;;
    *infra*|*deploy*|*ci*|*cd*|*.github*)
        AUTO_CATEGORY="infra"
        ;;
    *db*|*database*|*migration*|*models*|*schema*)
        AUTO_CATEGORY="database"
        ;;
    *auth*|*security*|*permission*)
        AUTO_CATEGORY="security"
        ;;
esac

# 拡張子からタグを推定
case "$EXTENSION" in
    py)
        AUTO_TAGS='["python"]'
        [ "$AUTO_CATEGORY" = "other" ] && AUTO_CATEGORY="backend"
        ;;
    js|ts)
        AUTO_TAGS='["javascript"]'
        ;;
    tsx|jsx)
        AUTO_TAGS='["react"]'
        [ "$AUTO_CATEGORY" = "other" ] && AUTO_CATEGORY="frontend"
        ;;
    vue)
        AUTO_TAGS='["vue"]'
        [ "$AUTO_CATEGORY" = "other" ] && AUTO_CATEGORY="frontend"
        ;;
    go)
        AUTO_TAGS='["golang"]'
        [ "$AUTO_CATEGORY" = "other" ] && AUTO_CATEGORY="backend"
        ;;
    rs)
        AUTO_TAGS='["rust"]'
        [ "$AUTO_CATEGORY" = "other" ] && AUTO_CATEGORY="backend"
        ;;
    rb)
        AUTO_TAGS='["ruby"]'
        [ "$AUTO_CATEGORY" = "other" ] && AUTO_CATEGORY="backend"
        ;;
    java|kt|kts)
        AUTO_TAGS='["java"]'
        [ "$AUTO_CATEGORY" = "other" ] && AUTO_CATEGORY="backend"
        ;;
    swift)
        AUTO_TAGS='["swift"]'
        ;;
    php)
        AUTO_TAGS='["php"]'
        [ "$AUTO_CATEGORY" = "other" ] && AUTO_CATEGORY="backend"
        ;;
    sql)
        AUTO_TAGS='["sql"]'
        [ "$AUTO_CATEGORY" = "other" ] && AUTO_CATEGORY="database"
        ;;
    css|scss|sass|less)
        AUTO_TAGS='["css"]'
        [ "$AUTO_CATEGORY" = "other" ] && AUTO_CATEGORY="ui"
        ;;
    html|htm)
        AUTO_TAGS='["html"]'
        [ "$AUTO_CATEGORY" = "other" ] && AUTO_CATEGORY="frontend"
        ;;
    md)
        AUTO_TAGS='["markdown"]'
        [ "$AUTO_CATEGORY" = "other" ] && AUTO_CATEGORY="docs"
        ;;
    yaml|yml)
        AUTO_TAGS='["yaml", "config"]'
        ;;
    json)
        AUTO_TAGS='["json", "config"]'
        ;;
    sh)
        AUTO_TAGS='["bash", "shell"]'
        ;;
    dockerfile|Dockerfile)
        AUTO_TAGS='["docker"]'
        [ "$AUTO_CATEGORY" = "other" ] && AUTO_CATEGORY="infra"
        ;;
esac

# 見出し（headline。Memory Service が必須にしている。1〜80 文字・改行なし）
# 決まった形「<ファイル名>」の編集の記録。…（ファイル名の制御文字と、行を分ける U+0085・U+2028・U+2029 は空白にする）。80 文字（コードポイント）を超えるときは、ファイル名を先頭から削って … を付ける
HEADLINE=$(jq -nr --arg name "$FILENAME" '
    ($name | gsub("[\u0000-\u001f\u007f\u0085\u2028\u2029]"; " ")) as $n
    | "」の編集の記録。このファイルの変更の経緯を追うときに要る" as $suf
    | (80 - ("「" | length) - ($suf | length)) as $room
    | (if ($n | length) <= $room then $n
       else "…" + $n[(($n | length) - ($room - 1)):] end) as $shown
    | "「" + $shown + $suf' 2>/dev/null || echo "")
[ -z "$HEADLINE" ] && HEADLINE="ファイルの編集の記録。このファイルの変更の経緯を追うときに要る"

# Memory Serviceに保存（jqで安全にJSONを構築）
PAYLOAD=$(jq -n \
    --arg content "$SUMMARY" \
    --arg headline "$HEADLINE" \
    --arg scope_id "$PROJECT_ID" \
    --arg category "$AUTO_CATEGORY" \
    --argjson tags "$AUTO_TAGS" \
    --arg file "$FILE_PATH" \
    --arg filename "$FILENAME" \
    --arg extension "$EXTENSION" \
    --arg directory "$DIRNAME" \
    --arg user "$USER_ID" \
    --arg team_id "$TEAM_ID" \
    --arg session_id "$SESSION_ID" \
    '{
        content: $content,
        headline: $headline,
        type: "work",
        importance: 0.3,
        scope: "project",
        scope_id: $scope_id,
        category: $category,
        tags: $tags,
        scenes: ["build"],
        source: "hook:post-edit",
        session_id: (if $session_id == "" then null else $session_id end),
        metadata: {
            file: $file,
            filename: $filename,
            extension: $extension,
            directory: $directory,
            action: "edit",
            user: $user,
            team_id: $team_id
        }
    }')

isac_curl -s --max-time 3 -X POST "$MEMORY_URL/store" \
    -H "Content-Type: application/json" \
    -d "$PAYLOAD" > /dev/null 2>&1 || true

isac_log "post-edit" "OK project=$PROJECT_ID file=$FILENAME category=$AUTO_CATEGORY"
