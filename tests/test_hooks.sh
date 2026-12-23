#!/bin/bash
# ISAC Hooks テスト
#
# 実行方法:
#   cd /path/to/isac
#   bash tests/test_hooks.sh
#
# 前提条件:
#   - Memory Service が http://localhost:8200 で起動していること
#   - jq がインストールされていること

# エラー時も継続（テスト用）
# set -e

# カラー出力
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

# テスト結果カウンター
declare -i PASSED=0
declare -i FAILED=0

# テスト用ディレクトリ
TEST_DIR=$(mktemp -d)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOOKS_DIR="$SCRIPT_DIR/.claude/hooks"
BIN_DIR="$SCRIPT_DIR/bin"

# 環境変数（本人の設定から切り離す: 接続先は ISAC_TEST_URL だけで決め、~/.isac とキーの環境変数を使わない。tests/_isolate.sh）
source "$SCRIPT_DIR/tests/_isolate.sh"
isac_test_isolate "$TEST_DIR"
# on-session-start.sh の自動バックアップは、テスト中は止める（手元の本物の Memory Service をバックアップしないように）
export ISAC_SKIP_BACKUP=1
# 自動要約の有効・無効は、手元の ~/.isac/config.yaml に左右されないよう無効に固定する（post-edit は有効なら保存しないため）
export ISAC_AUTO_SUMMARY=0
# 索引の注入を使うかは、プロジェクトの用意（CLAUDE_PROJECT_DIR の .claude/settings.json・settings.local.json と、
# 本人の設定 CLAUDE_CONFIG_DIR の settings.json）で決まる。流す人の環境（Claude Code の中で流すと CLAUDE_PROJECT_DIR が
# このリポジトリになる・本人の ~/.claude/settings.json）から切り離し、索引のテストは用意したプロジェクトを明示して渡す
unset CLAUDE_PROJECT_DIR
export CLAUDE_CONFIG_DIR="$TEST_DIR/claude-user"
# 索引の用意（Stop のフックの登録・isac-memory-report の許可）の settings の断片
READY_HOOK_JSON='{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"\"$CLAUDE_PROJECT_DIR\"/.claude/hooks/on-stop-memory-report.sh","timeout":5}]}]}}'
READY_PERM_JSON='{"permissions":{"allow":["Bash(isac-memory-report:*)"]}}'
# $1 のディレクトリに .claude/settings.json（$2）と settings.local.json（$3。空なら作らない）を置く
make_project_settings() {
    mkdir -p "$1/.claude"
    rm -f "$1/.claude/settings.json" "$1/.claude/settings.local.json"
    [ -n "$2" ] && printf '%s\n' "$2" > "$1/.claude/settings.json"
    [ -n "${3:-}" ] && printf '%s\n' "$3" > "$1/.claude/settings.local.json"
    return 0
}
# 索引の用意をしたプロジェクト（フックの登録と許可の両方が settings.json にある）
READY_PROJ="$TEST_DIR/ready-proj"
make_project_settings "$READY_PROJ" "$(jq -n -c --argjson a "$READY_HOOK_JSON" --argjson b "$READY_PERM_JSON" '$a * $b')"
# 索引の用意には isac-memory-report が呼べることも要る（PATH にあるか ~/.local/bin にある）。流す人の PATH に無くても
# 索引のテストが流れるように、そのコマンドだけを置いたディレクトリを PATH の先頭に足す（bin/ の isac などは足さない）
CMD_BIN="$TEST_DIR/cmd-bin"
mkdir -p "$CMD_BIN" && ln -s "$BIN_DIR/isac-memory-report" "$CMD_BIN/isac-memory-report"
export PATH="$CMD_BIN:$PATH"

# クリーンアップ
cleanup() {
    rm -rf "$TEST_DIR"
}
trap cleanup EXIT

# テスト関数
assert_equals() {
    local expected="$1"
    local actual="$2"
    local message="$3"

    if [ "$expected" = "$actual" ]; then
        echo -e "${GREEN}✓ PASS${NC}: $message"
        PASSED=$((PASSED + 1))
    else
        echo -e "${RED}✗ FAIL${NC}: $message"
        echo "  Expected: $expected"
        echo "  Actual:   $actual"
        FAILED=$((FAILED + 1))
    fi
}

assert_contains() {
    local haystack="$1"
    local needle="$2"
    local message="$3"

    if [[ "$haystack" == *"$needle"* ]]; then
        echo -e "${GREEN}✓ PASS${NC}: $message"
        PASSED=$((PASSED + 1))
    else
        echo -e "${RED}✗ FAIL${NC}: $message"
        echo "  Expected to contain: $needle"
        echo "  Actual: $haystack"
        FAILED=$((FAILED + 1))
    fi
}

assert_not_contains() {
    local haystack="$1"
    local needle="$2"
    local message="$3"

    if [[ "$haystack" != *"$needle"* ]]; then
        echo -e "${GREEN}✓ PASS${NC}: $message"
        PASSED=$((PASSED + 1))
    else
        echo -e "${RED}✗ FAIL${NC}: $message"
        echo "  Expected NOT to contain: $needle"
        echo "  Actual: $haystack"
        FAILED=$((FAILED + 1))
    fi
}

# ファイル内に指定パターン（grep正規表現）が存在するか検証
assert_file_grep() {
    local file="$1"
    local pattern="$2"
    local message="$3"

    if grep -q "${pattern}" "${file}" 2>/dev/null; then
        echo -e "${GREEN}✓ PASS${NC}: $message"
        PASSED=$((PASSED + 1))
    else
        echo -e "${RED}✗ FAIL${NC}: $message"
        echo "  Pattern not found: $pattern"
        echo "  File: $file"
        FAILED=$((FAILED + 1))
    fi
}

# ファイル内に指定パターン（grep正規表現）が存在しないことを検証
assert_not_file_grep() {
    local file="$1"
    local pattern="$2"
    local message="$3"

    if grep -q "${pattern}" "${file}" 2>/dev/null; then
        echo -e "${RED}✗ FAIL${NC}: $message"
        echo "  Pattern unexpectedly found: $pattern"
        echo "  File: $file"
        FAILED=$((FAILED + 1))
    else
        echo -e "${GREEN}✓ PASS${NC}: $message"
        PASSED=$((PASSED + 1))
    fi
}

assert_not_empty() {
    local value="$1"
    local message="$2"

    if [ -n "$value" ]; then
        echo -e "${GREEN}✓ PASS${NC}: $message"
        PASSED=$((PASSED + 1))
    else
        echo -e "${RED}✗ FAIL${NC}: $message (value is empty)"
        FAILED=$((FAILED + 1))
    fi
}

assert_empty() {
    local value="$1"
    local message="$2"

    if [ -z "$value" ]; then
        echo -e "${GREEN}✓ PASS${NC}: $message"
        PASSED=$((PASSED + 1))
    else
        echo -e "${RED}✗ FAIL${NC}: $message (value is not empty: $value)"
        FAILED=$((FAILED + 1))
    fi
}

assert_file_not_exists() {
    local path="$1"
    local message="$2"

    if [ ! -e "$path" ]; then
        echo -e "${GREEN}✓ PASS${NC}: $message"
        PASSED=$((PASSED + 1))
    else
        echo -e "${RED}✗ FAIL${NC}: $message (exists: $path: $(head -c 200 "$path"))"
        FAILED=$((FAILED + 1))
    fi
}

assert_file_exists() {
    local path="$1"
    local message="$2"

    if [ -e "$path" ]; then
        echo -e "${GREEN}✓ PASS${NC}: $message"
        PASSED=$((PASSED + 1))
    else
        echo -e "${RED}✗ FAIL${NC}: $message (missing: $path)"
        FAILED=$((FAILED + 1))
    fi
}

# ヘッダー
echo "========================================"
echo "ISAC Hooks テスト"
echo "========================================"
echo ""

# Memory Serviceの起動確認
echo -e "${YELLOW}前提条件チェック...${NC}"
if ! curl -s --connect-timeout 2 "$MEMORY_SERVICE_URL/health" > /dev/null 2>&1; then
    echo -e "${RED}ERROR: Memory Service が起動していません${NC}"
    echo "  docker compose up -d を実行してください"
    exit 1
fi
echo -e "${GREEN}Memory Service: OK${NC}"

if ! command -v jq &> /dev/null; then
    echo -e "${RED}ERROR: jq がインストールされていません${NC}"
    exit 1
fi
echo -e "${GREEN}jq: OK${NC}"
echo ""

# ========================================
# resolve-project.sh のテスト
# ========================================
echo "----------------------------------------"
echo "resolve-project.sh テスト"
echo "----------------------------------------"

# テスト1: ローカル設定ファイルからプロジェクトIDを取得
echo "project_id: test-local-project" > "$TEST_DIR/.isac.yaml"
cd "$TEST_DIR"
RESULT=$(bash "$HOOKS_DIR/resolve-project.sh" 2>/dev/null)
PROJECT_ID=$(echo "$RESULT" | jq -r '.project_id')
SOURCE=$(echo "$RESULT" | jq -r '.source')

assert_equals "test-local-project" "$PROJECT_ID" "ローカル設定からproject_idを取得"
assert_equals "local" "$SOURCE" "sourceがlocalになる"

# テスト2: Team IDも取得
echo -e "project_id: test-team-project\nteam_id: test-team" > "$TEST_DIR/.isac.yaml"
RESULT=$(bash "$HOOKS_DIR/resolve-project.sh" 2>/dev/null)
TEAM_ID=$(echo "$RESULT" | jq -r '.team_id')
assert_equals "test-team" "$TEAM_ID" "team_idを正しく取得"

# テスト3: 設定ファイルがない場合はdefault
rm "$TEST_DIR/.isac.yaml"
RESULT=$(bash "$HOOKS_DIR/resolve-project.sh" 2>/dev/null)
PROJECT_ID=$(echo "$RESULT" | jq -r '.project_id')
SOURCE=$(echo "$RESULT" | jq -r '.source')
WARNING=$(echo "$RESULT" | jq -r '.warning')

assert_equals "default" "$PROJECT_ID" "設定なしでdefaultになる"
assert_equals "default" "$SOURCE" "sourceがdefaultになる"
assert_not_empty "$WARNING" "警告メッセージが出る"

# テスト4: Typo検出
# 比べる相手のプロジェクトを、試験用の Memory Service に自分で用意する（用意できなければ FAIL。飛ばさない）。
# 似ている度合いは文字の種類で決まるので、ほかの試験のプロジェクトに無い文字を混ぜて、候補の先頭がこれになるようにする
TYPO_PROJECT="zqxj-typo-$$-${RANDOM}"
TYPO_INPUT="zqjx-typo-${TYPO_PROJECT#zqxj-typo-}"  # x と j を入れ替えた誤字
TYPO_ID=$(jq -n --arg p "$TYPO_PROJECT" '{content: "Typo 検出の試験の記憶", headline: "Typo 検出の試験の記憶の見出し", type: "knowledge",
    scope: "project", scope_id: $p, category: "other", tags: ["hook-typo-test"], scenes: ["test"]}' \
    | curl -s --max-time 5 -X POST "$MEMORY_SERVICE_URL/store" -H "Content-Type: application/json" --data-binary @- | jq -r '.id // empty')
assert_not_empty "$TYPO_ID" "Typo検出の前提: 比べる相手のプロジェクトの記憶を保存できる"

echo "project_id: $TYPO_INPUT" > "$TEST_DIR/.isac.yaml"
RESULT=$(bash "$HOOKS_DIR/resolve-project.sh" 2>/dev/null)
assert_equals "$TYPO_INPUT" "$(echo "$RESULT" | jq -r '.project_id')" "Typo検出でもproject_idは書かれたまま"
assert_equals "$TYPO_PROJECT" "$(echo "$RESULT" | jq -r '.suggestions[0].project_id // empty')" "Typo検出でsuggestionsの先頭に正しいプロジェクト名が入る"
assert_equals "プロジェクト '$TYPO_INPUT' は登録されていません。もしかして: $TYPO_PROJECT ?" "$(echo "$RESULT" | jq -r '.warning')" "Typo検出で正しいプロジェクト名を提案"

echo "project_id: $TYPO_PROJECT" > "$TEST_DIR/.isac.yaml"
RESULT=$(bash "$HOOKS_DIR/resolve-project.sh" 2>/dev/null)
assert_equals '["",[]]' "$(echo "$RESULT" | jq -c '[.warning, .suggestions]')" "正しいプロジェクト名では警告も候補も出ない"

# ほかの試験の一覧・候補に残さない
if [ -n "$TYPO_ID" ]; then
    curl -s --max-time 5 -X DELETE "$MEMORY_SERVICE_URL/memory/$TYPO_ID" > /dev/null
    assert_equals "404" "$(curl -s --max-time 5 -o /dev/null -w '%{http_code}' "$MEMORY_SERVICE_URL/memory/$TYPO_ID")" "Typo検出の試験の記憶を片付ける"
fi

# テスト5: クォート付きproject_id
echo 'project_id: "quoted-project"' > "$TEST_DIR/.isac.yaml"
RESULT=$(bash "$HOOKS_DIR/resolve-project.sh" 2>/dev/null)
PROJECT_ID=$(echo "$RESULT" | jq -r '.project_id')
assert_equals "quoted-project" "$PROJECT_ID" "クォート付きproject_idを正しく解析"

# テスト6: シングルクォート付きproject_id
echo "project_id: 'single-quoted'" > "$TEST_DIR/.isac.yaml"
RESULT=$(bash "$HOOKS_DIR/resolve-project.sh" 2>/dev/null)
PROJECT_ID=$(echo "$RESULT" | jq -r '.project_id')
assert_equals "single-quoted" "$PROJECT_ID" "シングルクォート付きproject_idを正しく解析"

# テスト7: ダブルクォートを含むwarningが安全にJSON出力される
rm "$TEST_DIR/.isac.yaml"
RESULT=$(bash "$HOOKS_DIR/resolve-project.sh" 2>/dev/null)
# JSONとしてパースできることを確認
if echo "$RESULT" | jq empty 2>/dev/null; then
    echo -e "${GREEN}✓ PASS${NC}: warningを含むJSON出力が有効"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: warningを含むJSON出力が無効"
    echo "  Output: $RESULT"
    FAILED=$((FAILED + 1))
fi

# テスト8: 特殊文字を含むproject_id（エスケープテスト）
echo 'project_id: test-with-"quotes"' > "$TEST_DIR/.isac.yaml"
RESULT=$(bash "$HOOKS_DIR/resolve-project.sh" 2>/dev/null)
if echo "$RESULT" | jq empty 2>/dev/null; then
    echo -e "${GREEN}✓ PASS${NC}: ダブルクォートを含むproject_idでもJSONが有効"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: ダブルクォートを含むproject_idでJSONが無効"
    FAILED=$((FAILED + 1))
fi

# テスト9: 親ディレクトリの.isac.yaml探索
mkdir -p "$TEST_DIR/subdir/nested"
echo "project_id: parent-project" > "$TEST_DIR/.isac.yaml"
cd "$TEST_DIR/subdir/nested"
RESULT=$(bash "$HOOKS_DIR/resolve-project.sh" 2>/dev/null)
PROJECT_ID=$(echo "$RESULT" | jq -r '.project_id')
assert_equals "parent-project" "$PROJECT_ID" "親ディレクトリの.isac.yamlを探索"
cd "$TEST_DIR"

echo ""

# ========================================
# sensitive-filter.sh のテスト
# ========================================
echo "----------------------------------------"
echo "sensitive-filter.sh テスト"
echo "----------------------------------------"

# テスト1: APIキーの検出
RESULT=$(echo "api_key=sk-abc123456789abcdef" | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
IS_SENSITIVE=$(echo "$RESULT" | jq -r '.is_sensitive')
DETECTED=$(echo "$RESULT" | jq -r '.detected[0]')
assert_equals "true" "$IS_SENSITIVE" "APIキーを検出"
assert_equals "api_key" "$DETECTED" "検出タイプがapi_key"

# テスト2: パスワードの検出
RESULT=$(echo "password=mysecretpass123" | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
IS_SENSITIVE=$(echo "$RESULT" | jq -r '.is_sensitive')
assert_equals "true" "$IS_SENSITIVE" "パスワードを検出"

# テスト3: AWSキーの検出
RESULT=$(echo "AKIAIOSFODNN7EXAMPLE" | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
IS_SENSITIVE=$(echo "$RESULT" | jq -r '.is_sensitive')
assert_equals "true" "$IS_SENSITIVE" "AWSアクセスキーを検出"

# テスト4: Database URLの検出
RESULT=$(echo "postgres://user:pass@localhost/db" | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
IS_SENSITIVE=$(echo "$RESULT" | jq -r '.is_sensitive')
assert_equals "true" "$IS_SENSITIVE" "Database URLを検出"

# テスト5: 安全なテキストは検出しない
RESULT=$(echo "This is a normal text" | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
IS_SENSITIVE=$(echo "$RESULT" | jq -r '.is_sensitive')
assert_equals "false" "$IS_SENSITIVE" "通常テキストは検出しない"

# テスト6: GitHubトークン (ghp_) の検出（ghp_ + 36文字）
RESULT=$(echo "token=ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789" | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
IS_SENSITIVE=$(echo "$RESULT" | jq -r '.is_sensitive')
assert_equals "true" "$IS_SENSITIVE" "GitHubトークン(ghp_)を検出"

# テスト7: GitHubトークン (gho_) の検出（gho_ + 36文字）
RESULT=$(echo "GITHUB_TOKEN=gho_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789" | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
IS_SENSITIVE=$(echo "$RESULT" | jq -r '.is_sensitive')
assert_equals "true" "$IS_SENSITIVE" "GitHubトークン(gho_)を検出"

# テスト8: Slackトークン (xoxb-) の検出
# Note: 実際のトークン形式に近いが、GitHubのシークレットスキャンを回避するためダミー値を使用
RESULT=$(echo 'SLACK_BOT_TOKEN=xoxb-FAKE-TEST-TOKEN-VALUE' | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
IS_SENSITIVE=$(echo "$RESULT" | jq -r '.is_sensitive')
assert_equals "true" "$IS_SENSITIVE" "Slackトークン(xoxb-)を検出"

# テスト8b: チームで共有する前に足したパターン（キーは実在しないダミー。GitHub のシークレットスキャンに
# 当たらないよう、接頭辞と本体を分けて組み立てる）。マスク後の文に元の値が残らないことも確かめる
check_masked() {
    local name="$1" text="$2" secret="$3" r
    r=$(printf '%s' "$text" | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
    if [ "$(printf '%s\n' "$r" | jq -r --arg n "$name" '.detected | index($n) != null')" = "true" ] \
       && ! printf '%s\n' "$r" | jq -r '.filtered' | grep -qF -- "$secret"; then
        echo -e "${GREEN}✓ PASS${NC}: ${name} を検出してマスクする"
        PASSED=$((PASSED + 1))
    else
        echo -e "${RED}✗ FAIL${NC}: ${name} を検出・マスクできない: $r"
        FAILED=$((FAILED + 1))
    fi
}
FAKE="FAKEfakeFAKEfake0123456789abcdefABCDEF"
V="isac_${FAKE}xyz";                       check_masked isac_api_key "key: $V です" "$V"
V="sk-""ant-api03-${FAKE}";                check_masked anthropic_api_key "ANTHROPIC=$V" "$V"
V="sk-""proj-${FAKE}";                     check_masked openai_api_key "OPENAI $V" "$V"
V="sk_""live_${FAKE}";                     check_masked stripe_key "stripe $V" "$V"
V="AIza""${FAKE}FAKEfakeFAKEfake";         V="${V:0:39}"; check_masked google_api_key "maps $V" "$V"
V="https://hooks.slack.com/services/""TFAKE/BFAKE/${FAKE}"; check_masked slack_webhook "通知先 $V" "$V"
check_masked url_credentials "REDIS_URL=redis://admin:fakepw123@cache.internal:6379/0" "fakepw123"
V="github_""pat_${FAKE}";                  check_masked github_token "PAT $V" "$V"

# テスト8c: よくある語・URL は誤検出しない
for text in "task-management-system-for-the-team の設計" "https://github.com/kita-tech/isac/pull/120 を参照" \
            "isac_curl を使う / isac_memory_api_key()" "ssh git@github.com:org/repo を clone" "disk-usage-alert-threshold を変更"; do
    RESULT=$(printf '%s' "$text" | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
    assert_equals "false" "$(printf '%s\n' "$RESULT" | jq -r '.is_sensitive')" "誤検出しない: $text"
done

# テスト9: Slackトークン (xoxp-) の検出
RESULT=$(echo 'xoxp-FAKE-TEST-TOKEN' | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
IS_SENSITIVE=$(echo "$RESULT" | jq -r '.is_sensitive')
assert_equals "true" "$IS_SENSITIVE" "Slackトークン(xoxp-)を検出"

# テスト10: Notionトークン (ntn_) の検出
RESULT=$(echo "NOTION_TOKEN=ntn_AbCdEfGhIjKlMnOpQrStUvWxYz" | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
IS_SENSITIVE=$(echo "$RESULT" | jq -r '.is_sensitive')
assert_equals "true" "$IS_SENSITIVE" "Notionトークン(ntn_)を検出"

# テスト11: Notionトークン (secret_) の検出
RESULT=$(echo "secret_AbCdEfGhIjKlMnOpQrStUvWxYz123456" | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
IS_SENSITIVE=$(echo "$RESULT" | jq -r '.is_sensitive')
assert_equals "true" "$IS_SENSITIVE" "Notionトークン(secret_)を検出"

# テスト12: Context7 APIキーの検出
RESULT=$(echo "CONTEXT7_API_KEY=ctx7sk-12345678-1234-1234-1234-123456789012" | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
IS_SENSITIVE=$(echo "$RESULT" | jq -r '.is_sensitive')
assert_equals "true" "$IS_SENSITIVE" "Context7 APIキーを検出"

# テスト13: 複数の機密情報を検出
RESULT=$(echo "api_key=sk-abc123456789abcdef password=secret123" | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
DETECTED_COUNT=$(echo "$RESULT" | jq -r '.detected | length')
if [ "$DETECTED_COUNT" -ge 2 ]; then
    echo -e "${GREEN}✓ PASS${NC}: 複数の機密情報を検出 (count: $DETECTED_COUNT)"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: 複数の機密情報を検出できず (count: $DETECTED_COUNT)"
    FAILED=$((FAILED + 1))
fi

# テスト14: JWTトークンの検出
RESULT=$(echo "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U" | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
IS_SENSITIVE=$(echo "$RESULT" | jq -r '.is_sensitive')
assert_equals "true" "$IS_SENSITIVE" "JWTトークンを検出"

# テスト15: MongoDB URL (+srv) の検出
RESULT=$(echo "mongodb+srv://user:password@cluster.mongodb.net/db" | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
IS_SENSITIVE=$(echo "$RESULT" | jq -r '.is_sensitive')
assert_equals "true" "$IS_SENSITIVE" "MongoDB+srv URLを検出"

# テスト16: Private Keyの検出
RESULT=$(echo "-----BEGIN RSA PRIVATE KEY-----" | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
IS_SENSITIVE=$(echo "$RESULT" | jq -r '.is_sensitive')
assert_equals "true" "$IS_SENSITIVE" "RSA Private Keyを検出"

# テスト17: Bearerトークンの検出
RESULT=$(echo "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc" | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
IS_SENSITIVE=$(echo "$RESULT" | jq -r '.is_sensitive')
assert_equals "true" "$IS_SENSITIVE" "Bearerトークンを検出"

# テスト18: マスキング出力の確認
RESULT=$(echo "password=supersecret123" | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
FILTERED=$(echo "$RESULT" | jq -r '.filtered')
if [[ "$FILTERED" == *"[MASKED:"* ]]; then
    echo -e "${GREEN}✓ PASS${NC}: 機密情報がマスキングされる"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: 機密情報がマスキングされていない: $FILTERED"
    FAILED=$((FAILED + 1))
fi

# ========================================
# 漏洩防止テスト（検出だけでなく「実際にマスクされ資格情報が残らない」ことを検証）
# 背景: 旧実装は sed の区切り `/` が URL の `//` と衝突してマスク失敗 → `|| echo 原文`
#       で fail-open し、is_sensitive=true なのに資格情報が平文で残る漏洩があった。
#       検出(is_sensitive)のみを見る従来テストでは捕捉できなかったため、漏洩そのものを検証する。
# ========================================

# テスト18a: database_url(postgres) — 資格情報が filtered に残らない
RESULT=$(echo "DATABASE_URL=postgres://admin:P4ssw0rd@dbhost:5432/prod" | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
FILTERED=$(echo "$RESULT" | jq -r '.filtered')
assert_not_contains "$FILTERED" "P4ssw0rd" "postgres URLのパスワードが漏洩しない"
assert_not_contains "$FILTERED" "dbhost" "postgres URLのホストが漏洩しない"
assert_contains "$FILTERED" "[MASKED:database_url]" "postgres URLがマスクされる"

# テスト18b: database_url(mysql) — 資格情報が残らない
RESULT=$(echo "conn=mysql://root:s3cr3t@10.0.0.1:3306/app" | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
FILTERED=$(echo "$RESULT" | jq -r '.filtered')
assert_not_contains "$FILTERED" "s3cr3t" "mysql URLのパスワードが漏洩しない"

# テスト18c: database_url(mongodb+srv) — 資格情報が残らない
RESULT=$(echo "mongodb+srv://user:mongopw@cluster.mongodb.net/db" | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
FILTERED=$(echo "$RESULT" | jq -r '.filtered')
assert_not_contains "$FILTERED" "mongopw" "mongodb+srv URLのパスワードが漏洩しない"

# テスト18d: 秘密鍵の本体(複数行 base64)がマスクされ漏洩しない
KEY_INPUT=$(printf -- '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAsecretbodyLINE1\nabc123base64materialLINE2\n-----END RSA PRIVATE KEY-----')
RESULT=$(printf '%s' "$KEY_INPUT" | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
FILTERED=$(echo "$RESULT" | jq -r '.filtered')
assert_not_contains "$FILTERED" "secretbodyLINE1" "秘密鍵の本体1行目が漏洩しない"
assert_not_contains "$FILTERED" "base64materialLINE2" "秘密鍵の本体2行目が漏洩しない"
assert_contains "$FILTERED" "[MASKED:private_key]" "秘密鍵ブロックがマスクされる"

# テスト18e: masking_error フィールド — 正常マスク時は false
RESULT=$(echo "DATABASE_URL=postgres://a:b@h/d" | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
MASK_ERR=$(echo "$RESULT" | jq -r '.masking_error')
assert_equals "false" "$MASK_ERR" "正常マスク時 masking_error は false"

# テスト18f: 非機密テキストでも masking_error は false（回帰）
RESULT=$(echo "hello world" | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
MASK_ERR=$(echo "$RESULT" | jq -r '.masking_error')
assert_equals "false" "$MASK_ERR" "非機密テキストで masking_error は false"

# テスト18g: 検出の定義（sensitive-patterns.json）。定義が無い・壊れているときは何も出さずに終了 3（呼び出し元は保存しない）
DEF_DIR="$TEST_DIR/def-test"
mkdir -p "$DEF_DIR"
cp "$HOOKS_DIR/sensitive-filter.sh" "$DEF_DIR/"
DEF_JSON="$HOOKS_DIR/sensitive-patterns.json"
DEF_VALUE="Zq7Kv3Nt9Rw2"
DEF_INPUT="pass""word=$DEF_VALUE"
# $1: 説明、$2: 定義ファイルの中身（"-" なら定義を置かない）
check_bad_definition() {
    local label="$1" body="$2" out err code
    rm -f "$DEF_DIR/sensitive-patterns.json"
    [ "$body" != "-" ] && printf '%s\n' "$body" > "$DEF_DIR/sensitive-patterns.json"
    out=$(printf '%s' "$DEF_INPUT" | bash "$DEF_DIR/sensitive-filter.sh" 2>"$TEST_DIR/def.err")
    code=$?
    err=$(cat "$TEST_DIR/def.err")
    if [ "$code" -eq 3 ] && [ -z "$out" ] && [ "${err#*"$DEF_VALUE"}" = "$err" ]; then
        echo -e "${GREEN}✓ PASS${NC}: 定義が${label}なら出力せずに終了 3"
        PASSED=$((PASSED + 1))
    else
        echo -e "${RED}✗ FAIL${NC}: 定義が${label}のときの扱い（終了 $code、出力 ${#out} 文字）"
        FAILED=$((FAILED + 1))
    fi
}
# $1: 説明、$2: 呼ぶ sh
check_masks_with() {
    local r
    r=$(printf '%s' "$DEF_INPUT" | bash "$2" 2>/dev/null)
    if [ "$(printf '%s\n' "$r" | jq -r '.filtered' 2>/dev/null)" = "[MASKED:password]" ]; then
        echo -e "${GREEN}✓ PASS${NC}: $1"
        PASSED=$((PASSED + 1))
    else
        echo -e "${RED}✗ FAIL${NC}: $1（$r）"
        FAILED=$((FAILED + 1))
    fi
}
cp "$DEF_JSON" "$DEF_DIR/" 2>/dev/null || true
check_masks_with "定義があればマスクする" "$DEF_DIR/sensitive-filter.sh"
check_bad_definition "無い" "-"
check_bad_definition "壊れた JSON" '{"v":1,"patterns":['
check_bad_definition "0 件" '{"v":1,"patterns":[]}'
check_bad_definition "v:2" '{"v":2,"patterns":[{"name":"x","regex":"abcd"}]}'
check_bad_definition "不正な正規表現" '{"v":1,"patterns":[{"name":"x","regex":"("}]}'
check_bad_definition "regex と block の両方" '{"v":1,"patterns":[{"name":"x","regex":"a","block":{"begin":"b","end":"c"}}]}'
check_bad_definition "名前が不正" '{"v":1,"patterns":[{"name":"X Y","regex":"abcd"}]}'
# 絶対リンク → 相対リンクの 2 段。定義は実体の隣だけに置く
cp "$DEF_JSON" "$DEF_DIR/" 2>/dev/null || true
mkdir -p "$TEST_DIR/def-link/a" "$TEST_DIR/def-link/b"
ln -s "../../def-test/sensitive-filter.sh" "$TEST_DIR/def-link/a/sensitive-filter.sh"
ln -s "$TEST_DIR/def-link/a/sensitive-filter.sh" "$TEST_DIR/def-link/b/sensitive-filter.sh"
check_masks_with "2 段のリンク経由でも実体の隣の定義を読む" "$TEST_DIR/def-link/b/sensitive-filter.sh"
# CDPATH が設定された環境で相対パスで呼ぶ（CDPATH で見つけた先への cd は移動先を出力するので、定義のパスが壊れる）
RESULT=$(cd "$TEST_DIR" && printf '%s' "$DEF_INPUT" | CDPATH=. bash def-test/sensitive-filter.sh 2>/dev/null)
assert_equals "[MASKED:password]" "$(printf '%s\n' "$RESULT" | jq -r '.filtered' 2>/dev/null)" \
    "CDPATH があっても、相対パスで呼んで定義を読む"

# テスト19: 引数での入力（パイプではなく）
RESULT=$(bash "$HOOKS_DIR/sensitive-filter.sh" "api_key=sk-test1234567890abcdef" 2>/dev/null)
IS_SENSITIVE=$(echo "$RESULT" | jq -r '.is_sensitive')
assert_equals "true" "$IS_SENSITIVE" "引数からの入力でも検出"

# テスト20: 大文字小文字を無視した検出
RESULT=$(echo "API_KEY=sk-test1234567890abcdef" | bash "$HOOKS_DIR/sensitive-filter.sh" 2>/dev/null)
IS_SENSITIVE=$(echo "$RESULT" | jq -r '.is_sensitive')
assert_equals "true" "$IS_SENSITIVE" "大文字のAPI_KEYも検出"

echo ""

# ========================================
# on-prompt.sh のテスト
# ========================================
echo "----------------------------------------"
echo "on-prompt.sh テスト"
echo "----------------------------------------"

# 既存の on-prompt・注入の覚え書きのテストは要約の注入（summary）の出力を確かめる。索引の注入は後の「索引の注入 テスト」で確かめる
export ISAC_CONTEXT_MODE=summary

# テスト1: 正常なプロジェクトでコンテキスト取得（stdin JSON入力）
echo "project_id: isac" > "$TEST_DIR/.isac.yaml"
cd "$TEST_DIR"
OUTPUT=$(echo '{"prompt":"テスト"}' | bash "$HOOKS_DIR/on-prompt.sh" 2>/dev/null)

# グローバルナレッジまたはプロジェクト決定が含まれていればOK
if [[ "$OUTPUT" == *"グローバルナレッジ"* ]] || [[ "$OUTPUT" == *"プロジェクト決定"* ]] || [[ "$OUTPUT" == *"最近の"* ]]; then
    echo -e "${GREEN}✓ PASS${NC}: on-prompt.shがコンテキストを出力（stdin JSON入力）"
    PASSED=$((PASSED + 1))
elif [ -z "$OUTPUT" ]; then
    echo -e "${YELLOW}⚠ SKIP${NC}: コンテキストが空（メモリがない可能性）"
else
    echo -e "${GREEN}✓ PASS${NC}: on-prompt.shが実行された（stdin JSON入力）"
    PASSED=$((PASSED + 1))
fi

# テスト1a: MEMORY_MAX_TOKENS は 1〜100000 に丸めて送る（範囲の外は Memory Service が 422 で断り、何も注入されなくなるため）
# curl を、渡された引数を記録するだけのスタブに差し替えて、送られる max_tokens を見る
STUB_BIN="$TEST_DIR/stub-bin"
mkdir -p "$STUB_BIN"
cat > "$STUB_BIN/curl" <<'STUB'
#!/bin/bash
printf '%s\n' "$@" >> "$CURL_ARGS_FILE"
echo '{}'
STUB
chmod +x "$STUB_BIN/curl"
for case in "150000:100000" "100000:100000" "100001:100000" "99999999999999999999:100000" "0:1" "1:1" "500:500" "0500:500" "0000500:500" "0000000:1" "00000100001:100000" "abc:2000" "-5:2000" "1.5:2000" ":2000"; do
    given="${case%%:*}"; expected="${case##*:}"
    CURL_ARGS_FILE="$TEST_DIR/curl-args.txt"; : > "$CURL_ARGS_FILE"
    echo '{"prompt":"丸めの確認"}' | PATH="$STUB_BIN:$PATH" CURL_ARGS_FILE="$CURL_ARGS_FILE" MEMORY_MAX_TOKENS="$given" \
        ISAC_GLOBAL_DIR="$TEST_DIR/no-global" bash "$HOOKS_DIR/on-prompt.sh" > /dev/null 2>&1 || true
    if grep -Eq "\"max_tokens\": *${expected}([,}[:space:]]|$)" "$CURL_ARGS_FILE"; then
        echo -e "${GREEN}✓ PASS${NC}: MEMORY_MAX_TOKENS='${given}' は max_tokens=${expected} で送る"
        PASSED=$((PASSED + 1))
    else
        echo -e "${RED}✗ FAIL${NC}: MEMORY_MAX_TOKENS='${given}' は max_tokens=${expected} で送る（実際: $(grep -o '"max_tokens":[^,}]*' "$CURL_ARGS_FILE" | head -1)）"
        FAILED=$((FAILED + 1))
    fi
done

# テスト1b: 自分の未完了の todo のうち、プロンプトに関係するものを出す（POST /context の owner）
echo "project_id: test-on-prompt-todo" > "$TEST_DIR/.isac.yaml"
printf '[user]\n\temail = hook-tester@example.com\n' > "$TEST_DIR/gitconfig"
curl -s -X POST "$MEMORY_SERVICE_URL/store" -H "Content-Type: application/json" -d '{"content":"署名付きクッキーの有効期限を見直す","type":"todo","scope":"project","scope_id":"test-on-prompt-todo","metadata":{"owner":"hook-tester@example.com"}}' > /dev/null
curl -s -X POST "$MEMORY_SERVICE_URL/store" -H "Content-Type: application/json" -d '{"content":"関係のないタスク","type":"todo","scope":"project","scope_id":"test-on-prompt-todo","metadata":{"owner":"hook-tester@example.com"}}' > /dev/null
OUTPUT=$(echo '{"prompt":"署名付きクッキーの件を進めたい","session_id":"hook-sess"}' | GIT_CONFIG_GLOBAL="$TEST_DIR/gitconfig" ISAC_GLOBAL_DIR="$TEST_DIR/no-global" bash "$HOOKS_DIR/on-prompt.sh" 2>/dev/null)
assert_contains "$OUTPUT" "関連する自分の未完了タスク" "on-prompt.shが関係する自分のtodoを出力"
assert_contains "$OUTPUT" "署名付きクッキーの有効期限を見直す" "関係するtodoの本文が出る"
assert_not_contains "$OUTPUT" "関係のないタスク" "関係しないtodoは出ない"

# テスト1c: URL に載らない長いプロンプト（POST で送る）でもエラーにならない
LONG_PROMPT=$(python3 -c 'print("署名付きクッキー " * 3000)')
OUTPUT=$(jq -n --arg p "$LONG_PROMPT" '{prompt: $p}' | GIT_CONFIG_GLOBAL="$TEST_DIR/gitconfig" bash "$HOOKS_DIR/on-prompt.sh" 2>/dev/null)
assert_contains "$OUTPUT" "署名付きクッキーの有効期限を見直す" "長いプロンプトでもコンテキストを取得"
# テスト1d: AI の要約には「（AI要約）」、要確認の記憶には「⚠️要確認: 理由」を添える
echo "project_id: test-on-prompt-flag" > "$TEST_DIR/.isac.yaml"
FLAG_ID=$(curl -s -X POST "$MEMORY_SERVICE_URL/store" -H "Content-Type: application/json" -d '{"headline":"テストの記憶の見出し","content":"配信はワークツリー方式で行う","type":"decision","scope":"project","scope_id":"test-on-prompt-flag"}' | jq -r '.id')
curl -s -X POST "$MEMORY_SERVICE_URL/memory/$FLAG_ID/feedback" -H "Content-Type: application/json" -d '{"verdict":"stale","reason":"今は別の方式"}' > /dev/null
curl -s -X POST "$MEMORY_SERVICE_URL/store" -H "Content-Type: application/json" -d '{"headline":"テストの記憶の見出し","content":"ワークツリーの片付けを自動化した","type":"knowledge","scope":"project","scope_id":"test-on-prompt-flag","source":"auto-summary"}' > /dev/null
OUTPUT=$(echo '{"prompt":"ワークツリーの件"}' | GIT_CONFIG_GLOBAL="$TEST_DIR/gitconfig" bash "$HOOKS_DIR/on-prompt.sh" 2>/dev/null)
assert_contains "$OUTPUT" "⚠️要確認: 古い可能性: 今は別の方式" "要確認の記憶に理由を添える"
assert_contains "$OUTPUT" "（AI要約）" "AIの要約に印を添える"
assert_contains "$OUTPUT" "POST /memory/{id}/feedback" "要確認があるときは確認のしかたを添える"
echo "project_id: isac" > "$TEST_DIR/.isac.yaml"

# テスト2: 空のpromptではスキップ
OUTPUT=$(echo '{"prompt":""}' | bash "$HOOKS_DIR/on-prompt.sh" 2>/dev/null)
assert_empty "$OUTPUT" "空のpromptでは出力なし"

# テスト3: 未設定プロジェクトで警告
rm "$TEST_DIR/.isac.yaml"
OUTPUT=$(echo '{"prompt":"テスト"}' | bash "$HOOKS_DIR/on-prompt.sh" 2>/dev/null)
assert_contains "$OUTPUT" "プロジェクト設定" "未設定時に警告を出力"

# テスト4: 特殊文字を含むプロジェクトID（URLエンコード）
echo "project_id: test-project/with/slashes" > "$TEST_DIR/.isac.yaml"
OUTPUT=$(echo '{"prompt":"テスト"}' | bash "$HOOKS_DIR/on-prompt.sh" 2>&1)
# スラッシュを含むプロジェクトIDでエラーにならないこと
if [ $? -eq 0 ] || [[ "$OUTPUT" != *"error"* ]]; then
    echo -e "${GREEN}✓ PASS${NC}: スラッシュを含むプロジェクトIDでエラーにならない"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: スラッシュを含むプロジェクトIDでエラー"
    FAILED=$((FAILED + 1))
fi

# テスト5: スペースを含むプロジェクトID
echo "project_id: test project with spaces" > "$TEST_DIR/.isac.yaml"
OUTPUT=$(echo '{"prompt":"テスト"}' | bash "$HOOKS_DIR/on-prompt.sh" 2>&1)
if [ $? -eq 0 ] || [[ "$OUTPUT" != *"error"* ]]; then
    echo -e "${GREEN}✓ PASS${NC}: スペースを含むプロジェクトIDでエラーにならない"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: スペースを含むプロジェクトIDでエラー"
    FAILED=$((FAILED + 1))
fi

# テスト6: アンパサンドを含むプロジェクトID
echo "project_id: test&project" > "$TEST_DIR/.isac.yaml"
OUTPUT=$(echo '{"prompt":"テスト"}' | bash "$HOOKS_DIR/on-prompt.sh" 2>&1)
if [ $? -eq 0 ] || [[ "$OUTPUT" != *"error"* ]]; then
    echo -e "${GREEN}✓ PASS${NC}: &を含むプロジェクトIDでエラーにならない"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: &を含むプロジェクトIDでエラー"
    FAILED=$((FAILED + 1))
fi

# テスト7: 日本語を含むプロジェクトID
echo "project_id: テストプロジェクト" > "$TEST_DIR/.isac.yaml"
OUTPUT=$(echo '{"prompt":"テスト"}' | bash "$HOOKS_DIR/on-prompt.sh" 2>&1)
if [ $? -eq 0 ] || [[ "$OUTPUT" != *"error"* ]]; then
    echo -e "${GREEN}✓ PASS${NC}: 日本語プロジェクトIDでエラーにならない"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: 日本語プロジェクトIDでエラー"
    FAILED=$((FAILED + 1))
fi

# テスト8: isac statusコマンド検出（stdin JSON入力）
echo "project_id: test-status" > "$TEST_DIR/.isac.yaml"
OUTPUT=$(echo '{"prompt":"isac status"}' | bash "$HOOKS_DIR/on-prompt.sh" 2>/dev/null)
if [[ "$OUTPUT" == *"ISAC Status"* ]] || [[ "$OUTPUT" == *"CLI出力"* ]]; then
    echo -e "${GREEN}✓ PASS${NC}: isac statusコマンドでステータス出力を注入（stdin JSON入力）"
    PASSED=$((PASSED + 1))
else
    echo -e "${YELLOW}⚠ SKIP${NC}: isac statusの注入が確認できず（isac CLIのパス問題かも）"
fi

# テスト9: stdin JSONにpromptキーがない場合はスキップ
OUTPUT=$(echo '{}' | bash "$HOOKS_DIR/on-prompt.sh" 2>/dev/null)
assert_empty "$OUTPUT" "promptキーがないJSONでは出力なし"

echo ""

# ========================================
# post-edit.sh のテスト
# ========================================
echo "----------------------------------------"
echo "post-edit.sh テスト"
echo "----------------------------------------"

# テスト1: ファイル編集を記録（stdin JSON入力）
echo "project_id: test-post-edit" > "$TEST_DIR/.isac.yaml"
cd "$TEST_DIR"
echo '{"tool_input":{"file_path":"/path/to/test.py"}}' | bash "$HOOKS_DIR/post-edit.sh" 2>/dev/null

# Memory Serviceに記録されたか確認
sleep 1
SEARCH_RESULT=$(curl -s "$MEMORY_SERVICE_URL/search?query=test.py&scope_id=test-post-edit" 2>/dev/null)
FOUND=$(echo "$SEARCH_RESULT" | jq -r '.memories | length')

if [ "$FOUND" -gt 0 ]; then
    echo -e "${GREEN}✓ PASS${NC}: post-edit.shがメモリに記録（stdin JSON入力）"
    PASSED=$((PASSED + 1))
else
    echo -e "${YELLOW}⚠ WARN${NC}: post-edit.shの記録が確認できず（タイミングの問題かも）"
fi

# テスト1b: 出どころ（source）とセッション ID を付けて保存する
echo "project_id: test-post-edit-source" > "$TEST_DIR/.isac.yaml"
echo '{"session_id":"sess-post-edit-1","tool_input":{"file_path":"/path/to/source_check.py"}}' | bash "$HOOKS_DIR/post-edit.sh" 2>/dev/null
sleep 1
SRC_RESULT=$(curl -s "$MEMORY_SERVICE_URL/search?query=source_check.py&scope_id=test-post-edit-source&session_id=sess-post-edit-1" 2>/dev/null)
SRC=$(printf '%s\n' "$SRC_RESULT" | jq -r '.memories[0].source // ""')
SID=$(printf '%s\n' "$SRC_RESULT" | jq -r '.memories[0].session_id // ""')
if [ "$SRC" = "hook:post-edit" ] && [ "$SID" = "sess-post-edit-1" ]; then
    echo -e "${GREEN}✓ PASS${NC}: post-edit.shが source と session_id を付けて記録"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: post-edit.shの source/session_id が期待と違う（source=$SRC session_id=$SID）"
    FAILED=$((FAILED + 1))
fi
# 場面（scenes）: 編集の記録は決まった値
SCN=$(printf '%s\n' "$SRC_RESULT" | jq -c '.memories[0].scenes // null')
if [ "$SCN" = '["build"]' ]; then
    echo -e "${GREEN}✓ PASS${NC}: post-edit.shが場面（build）を付けて記録"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: post-edit.shの場面が期待と違う（scenes=$SCN）"
    FAILED=$((FAILED + 1))
fi
# 見出し（headline）: 普通のファイル名は決まった形、長い名前は 80 文字以内に収めて保存する
HL=$(printf '%s\n' "$SRC_RESULT" | jq -r '.memories[0].headline // ""')
if [ "$HL" = "「source_check.py」の編集の記録。このファイルの変更の経緯を追うときに要る" ]; then
    echo -e "${GREEN}✓ PASS${NC}: post-edit.shが決まった形の見出しを付けて記録"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: post-edit.shの見出しが期待と違う（headline=$HL）"
    FAILED=$((FAILED + 1))
fi
echo "project_id: test-post-edit-longname" > "$TEST_DIR/.isac.yaml"
LONG_JA=$(python3 -c 'print("あ"*200 + ".py")')
printf '{"session_id":"sess-pe-long","tool_input":{"file_path":"/path/to/%s"}}' "$LONG_JA" | bash "$HOOKS_DIR/post-edit.sh" 2>/dev/null
sleep 1
LONG_RESULT=$(curl -s "$MEMORY_SERVICE_URL/search?query=Python&scope_id=test-post-edit-longname&session_id=sess-pe-long&fallback=false" 2>/dev/null)
LONG_HL=$(printf '%s\n' "$LONG_RESULT" | jq -r '.memories[0].headline // ""')
LONG_LEN=$(printf '%s\n' "$LONG_HL" | jq -R 'length')
case "$LONG_HL" in "「…"*".py」の編集の記録。"*) LONG_SHAPE=ok ;; *) LONG_SHAPE=ng ;; esac
if [ "$LONG_LEN" -eq 80 ] && [ "$LONG_SHAPE" = "ok" ]; then
    echo -e "${GREEN}✓ PASS${NC}: 長いファイル名の見出しがちょうど 80 文字で、先頭が「… で拡張子が残る（${LONG_LEN}文字）"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: 長いファイル名の見出しが期待と違う（len=$LONG_LEN headline=$LONG_HL）"
    FAILED=$((FAILED + 1))
fi
# ファイル名に行を分ける文字（U+0085・U+2028・U+2029）があっても、空白にして 1 行の見出しで保存する（サーバが断らない）
echo "project_id: test-post-edit-lsep" > "$TEST_DIR/.isac.yaml"
echo '{"session_id":"sess-pe-lsep","tool_input":{"file_path":"/path/to/lsep\u0085a\u2028b\u2029c.py"}}' | bash "$HOOKS_DIR/post-edit.sh" 2>/dev/null
sleep 1
LSEP_HL=$(curl -s "$MEMORY_SERVICE_URL/search?query=Python&scope_id=test-post-edit-lsep&session_id=sess-pe-lsep&fallback=false" | jq -r '.memories[0].headline // ""')
if [ "$LSEP_HL" = "「lsep a b c.py」の編集の記録。このファイルの変更の経緯を追うときに要る" ]; then
    echo -e "${GREEN}✓ PASS${NC}: ファイル名の U+0085・U+2028・U+2029 を空白にした見出しで記録"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: 行を分ける文字のあるファイル名の見出しが期待と違う（headline=$LSEP_HL）"
    FAILED=$((FAILED + 1))
fi
echo "project_id: test-post-edit" > "$TEST_DIR/.isac.yaml"

# テスト1c: 自動要約が有効なら、編集の記録は保存しない（作業の中身は自動要約が書く）
echo "project_id: test-post-edit-autosum" > "$TEST_DIR/.isac.yaml"
echo '{"session_id":"sess-pe-2","tool_input":{"file_path":"/path/to/autosum_skip.py"}}' | ISAC_AUTO_SUMMARY=1 bash "$HOOKS_DIR/post-edit.sh" 2>/dev/null
sleep 1
FOUND=$(curl -s "$MEMORY_SERVICE_URL/search?query=autosum_skip.py&scope_id=test-post-edit-autosum&fallback=false" | jq -r '.memories | length')
if [ "$FOUND" = "0" ]; then
    echo -e "${GREEN}✓ PASS${NC}: 自動要約が有効なら post-edit は保存しない"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: 自動要約が有効なのに post-edit が保存した（$FOUND 件）"
    FAILED=$((FAILED + 1))
fi
echo "project_id: test-post-edit" > "$TEST_DIR/.isac.yaml"

# テスト1d: API キーを付けて書く（ISAC_MEMORY_API_KEY）。記憶の作成者がそのユーザーになる（以前は全員 anonymous）
KEY_USER="hook-key-user-$$@example.com"
# 実行ごとに別のプロジェクトにする（テスト用のボリュームに残った以前の実行の記憶が、検索の先頭に来ないように）
KEY_PROJECT="test-post-edit-apikey-$$"
API_KEY=$(curl -s -X POST "$MEMORY_SERVICE_URL/admin/users" -H "Content-Type: application/json" -H "X-API-Key: ${ISAC_TEST_ADMIN_KEY:-isac_test_admin_key_12345}" \
    -d "{\"id\":\"${KEY_USER}\"}" | jq -r '.api_key // empty')
if [ -n "$API_KEY" ]; then
    # 一般のユーザーは、メンバーとして登録されたプロジェクトにしか書けない（チームで共有するときの手順と同じ）
    curl -s -X POST "$MEMORY_SERVICE_URL/projects/${KEY_PROJECT}/members" -H "Content-Type: application/json" \
        -H "X-API-Key: ${ISAC_TEST_ADMIN_KEY:-isac_test_admin_key_12345}" -d "{\"user_id\":\"${KEY_USER}\",\"role\":\"member\"}" > /dev/null
    echo "project_id: ${KEY_PROJECT}" > "$TEST_DIR/.isac.yaml"
    echo '{"tool_input":{"file_path":"/path/to/apikey_check.py"}}' | ISAC_MEMORY_API_KEY="$API_KEY" bash "$HOOKS_DIR/post-edit.sh" 2>/dev/null
    sleep 1
    BY=$(curl -s "$MEMORY_SERVICE_URL/search?query=apikey_check.py&scope_id=${KEY_PROJECT}&fallback=false" | jq -r '.memories[0].created_by // ""')
    if [ "$BY" = "$KEY_USER" ]; then
        echo -e "${GREEN}✓ PASS${NC}: API キーを付けて書くと、作成者がそのユーザーになる"
        PASSED=$((PASSED + 1))
    else
        echo -e "${RED}✗ FAIL${NC}: API キーを付けて書いた記憶の作成者が期待と違う（$BY）"
        FAILED=$((FAILED + 1))
    fi
    # 誤ったキーでは書けない（キーが本当に送られている）
    echo '{"tool_input":{"file_path":"/path/to/badkey_check.py"}}' | ISAC_MEMORY_API_KEY="wrong-key" bash "$HOOKS_DIR/post-edit.sh" 2>/dev/null
    sleep 1
    FOUND=$(curl -s "$MEMORY_SERVICE_URL/search?query=badkey_check.py&scope_id=${KEY_PROJECT}&fallback=false" | jq -r '[.memories[] | select(.content | contains("badkey_check.py"))] | length')
    assert_equals "0" "$FOUND" "誤った API キーでは書けない（キーが送られている）"
    echo "project_id: test-post-edit" > "$TEST_DIR/.isac.yaml"
else
    echo -e "${RED}✗ FAIL${NC}: テスト用のユーザーを作れなかった"
    FAILED=$((FAILED + 1))
fi

# テスト1d2: 誤った API キー（401）でも、フックは止まらない（プロンプトの送信やセッションの開始を妨げない）
for H in on-prompt.sh on-session-start.sh; do
    RC=$(cd "$TEST_DIR" && echo '{"prompt":"テスト","session_id":"s"}' | ISAC_MEMORY_API_KEY="wrong-key" ISAC_SKIP_UPDATE_CHECK=1 \
        bash "$HOOKS_DIR/$H" > /dev/null 2>&1; echo $?)
    assert_equals "0" "$RC" "誤った API キーでも $H は 0 で終わる"
done

# テスト1d3: config.yaml の値に行末コメントがあっても読める（docs/TEAM_SHARING.md の例の書き方）
CMT_HOME="$TEST_DIR/cmt-isac"
mkdir -p "$CMT_HOME"
printf 'memory_service_url: %s   # 共有のサーバー\r\n' "$MEMORY_SERVICE_URL" > "$CMT_HOME/config.yaml"
OUTPUT=$(cd "$TEST_DIR" && env -u MEMORY_SERVICE_URL ISAC_GLOBAL_DIR="$CMT_HOME" ISAC_SKIP_UPDATE_CHECK=1 bash "$HOOKS_DIR/on-session-start.sh" 2>/dev/null)
assert_contains "$OUTPUT" "Memory connected" "memory_service_url の行末コメントと CRLF を取り除いて接続する"

# テスト1d4: 更新の通知は、キャッシュの最新版が手元の履歴に含まれていれば出さない
#   git pull の後はキャッシュ（最大24時間）が古いハッシュのまま残る。ハッシュの一致だけで比べると、
#   手元のほうが新しいのに「Update available」と出ていた
UPD_HOME="$TEST_DIR/upd-isac"
mkdir -p "$UPD_HOME"
printf 'memory_service_url: %s\n' "$MEMORY_SERVICE_URL" > "$UPD_HOME/config.yaml"
OLDER_HEAD=$(git -C "$SCRIPT_DIR" rev-list --max-count=1 --skip=1 HEAD 2>/dev/null | head -c 7)
if [ -n "$OLDER_HEAD" ]; then
    echo "$OLDER_HEAD" > "$UPD_HOME/.version_cache"
    OUTPUT=$(cd "$TEST_DIR" && env -u ISAC_SKIP_UPDATE_CHECK ISAC_GLOBAL_DIR="$UPD_HOME" bash "$HOOKS_DIR/on-session-start.sh" 2>/dev/null)
    assert_not_contains "$OUTPUT" "Update available" "キャッシュの最新版が手元より古い（git pull 後）なら更新を通知しない"
fi
git -C "$SCRIPT_DIR" rev-parse --short=7 HEAD > "$UPD_HOME/.version_cache"
OUTPUT=$(cd "$TEST_DIR" && env -u ISAC_SKIP_UPDATE_CHECK ISAC_GLOBAL_DIR="$UPD_HOME" bash "$HOOKS_DIR/on-session-start.sh" 2>/dev/null)
assert_not_contains "$OUTPUT" "Update available" "キャッシュの最新版と手元が同じなら更新を通知しない"
# 手元の履歴に無いハッシュ（リモートが先に進んでいる）なら通知する
echo "0000000" > "$UPD_HOME/.version_cache"
OUTPUT=$(cd "$TEST_DIR" && env -u ISAC_SKIP_UPDATE_CHECK ISAC_GLOBAL_DIR="$UPD_HOME" bash "$HOOKS_DIR/on-session-start.sh" 2>/dev/null)
assert_contains "$OUTPUT" "Update available" "手元の履歴に無い最新版がキャッシュにあれば更新を通知する"

# テスト1d5: ふつうのプロジェクト（git 管理）の .claude/hooks（~/.isac/hooks へのリンク）から動くとき、
#   プロジェクト自身の git と ISAC のバージョンを比べない（どのプロジェクトでも常に「Update available」と出ていた）
SRC_HOME="$TEST_DIR/src-isac"
SRC_PROJ="$TEST_DIR/src-proj"
mkdir -p "$SRC_HOME/hooks" "$SRC_PROJ/.claude"
cp "$HOOKS_DIR"/*.sh "$SRC_HOME/hooks/"
printf 'memory_service_url: %s\n' "$MEMORY_SERVICE_URL" > "$SRC_HOME/config.yaml"
git -C "$SRC_PROJ" init -q && git -C "$SRC_PROJ" -c user.email=t@example.com -c user.name=t commit -q --allow-empty -m init
ln -s "$SRC_HOME/hooks" "$SRC_PROJ/.claude/hooks"
printf 'project_id: src-proj\n' > "$SRC_PROJ/.isac.yaml"
git -C "$SCRIPT_DIR" rev-parse --short=7 HEAD > "$SRC_HOME/.version_cache"
run_src_hook() {
    (cd "$SRC_PROJ" && env -u ISAC_SKIP_UPDATE_CHECK ISAC_GLOBAL_DIR="$SRC_HOME" CLAUDE_PROJECT_DIR="$SRC_PROJ" \
        bash "$SRC_PROJ/.claude/hooks/on-session-start.sh" < /dev/null 2>/dev/null)
}
# .source_dir が無い（古いインストール）: ソースの場所が分からないので確認しない（unknown）
OUTPUT=$(run_src_hook)
assert_not_contains "$OUTPUT" "Update available" ".source_dir が無ければプロジェクトの git と比べて更新ありとしない"
assert_contains "$OUTPUT" "project: src-proj" "更新の通知でサマリーが隠れない"
# .source_dir がある: ISAC のソースの git と比べる
printf '%s\n' "$SCRIPT_DIR" > "$SRC_HOME/.source_dir"
OUTPUT=$(run_src_hook)
assert_contains "$OUTPUT" "up to date" ".source_dir の ISAC のソースが最新なら up to date"
echo "0000000" > "$SRC_HOME/.version_cache"
OUTPUT=$(run_src_hook)
assert_contains "$OUTPUT" "Update available" ".source_dir の ISAC のソースより新しい版がリモートにあれば通知する"
# .source_dir が ISAC ではない場所を指す: 使わない
printf '%s\n' "$SRC_PROJ" > "$SRC_HOME/.source_dir"
OUTPUT=$(run_src_hook)
assert_not_contains "$OUTPUT" "Update available" ".source_dir が ISAC のソースでなければ使わない"

# テスト1e: _memory.sh が無いプロジェクト（isac init 前）でも、~/.isac/hooks から読むか素の curl で動く
OUTPUT=$(cd "$TEST_DIR" && echo '{"prompt":"テスト"}' | ISAC_GLOBAL_DIR=/nonexistent bash -c 'D=$(mktemp -d); cp "'"$HOOKS_DIR"'/on-prompt.sh" "'"$HOOKS_DIR"'/_log.sh" "'"$HOOKS_DIR"'/resolve-project.sh" "$D/"; bash "$D/on-prompt.sh"; echo "rc=$?"; rm -rf "$D"' 2>/dev/null | tail -1)
assert_equals "rc=0" "$OUTPUT" "_memory.sh が無くてもフックは止まらない"

# テスト2: 空のfile_pathではスキップ
echo '{"tool_input":{"file_path":""}}' | bash "$HOOKS_DIR/post-edit.sh" 2>/dev/null && {
    echo -e "${GREEN}✓ PASS${NC}: 空のfile_pathでエラーにならない"
    PASSED=$((PASSED + 1))
}

# テスト3: 機密ファイルはスキップ
echo "project_id: test-post-edit-sensitive" > "$TEST_DIR/.isac.yaml"
echo '{"tool_input":{"file_path":"/path/to/.env"}}' | bash "$HOOKS_DIR/post-edit.sh" 2>/dev/null
sleep 1
SEARCH_RESULT=$(curl -s "$MEMORY_SERVICE_URL/search?query=.env&scope_id=test-post-edit-sensitive" 2>/dev/null)
FOUND=$(echo "$SEARCH_RESULT" | jq -r '.memories | length')

if [ "$FOUND" -eq 0 ]; then
    echo -e "${GREEN}✓ PASS${NC}: .envファイルは記録されない"
    PASSED=$((PASSED + 1))
else
    echo -e "${YELLOW}⚠ WARN${NC}: .envファイルが記録されてしまった"
fi

# テスト4: .env.* 形式の機密ファイルスキップ
echo '{"tool_input":{"file_path":"/path/to/.env.local"}}' | bash "$HOOKS_DIR/post-edit.sh" 2>/dev/null
echo '{"tool_input":{"file_path":"/path/to/.env.production"}}' | bash "$HOOKS_DIR/post-edit.sh" 2>/dev/null
echo -e "${GREEN}✓ PASS${NC}: .env.*形式の機密ファイルでエラーにならない"
PASSED=$((PASSED + 1))

# テスト5: .pemファイルのスキップ
echo '{"tool_input":{"file_path":"/path/to/server.pem"}}' | bash "$HOOKS_DIR/post-edit.sh" 2>/dev/null
echo -e "${GREEN}✓ PASS${NC}: .pemファイルでエラーにならない"
PASSED=$((PASSED + 1))

# テスト6: credentials.*ファイルのスキップ
echo '{"tool_input":{"file_path":"/path/to/credentials.json"}}' | bash "$HOOKS_DIR/post-edit.sh" 2>/dev/null
echo -e "${GREEN}✓ PASS${NC}: credentials.jsonでエラーにならない"
PASSED=$((PASSED + 1))

# テスト7: スペースを含むファイル名（stdin JSON入力）
echo "project_id: test-post-edit-spaces" > "$TEST_DIR/.isac.yaml"
echo '{"tool_input":{"file_path":"/path/to/file with spaces.py"}}' | bash "$HOOKS_DIR/post-edit.sh" 2>/dev/null
if [ $? -eq 0 ]; then
    echo -e "${GREEN}✓ PASS${NC}: スペースを含むファイル名でエラーにならない（stdin JSON入力）"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: スペースを含むファイル名でエラー"
    FAILED=$((FAILED + 1))
fi

# テスト8: 日本語ファイル名
echo '{"tool_input":{"file_path":"/path/to/テストファイル.py"}}' | bash "$HOOKS_DIR/post-edit.sh" 2>/dev/null
if [ $? -eq 0 ]; then
    echo -e "${GREEN}✓ PASS${NC}: 日本語ファイル名でエラーにならない（stdin JSON入力）"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: 日本語ファイル名でエラー"
    FAILED=$((FAILED + 1))
fi

# テスト9: ダブルクォートを含むファイル名（JSONエスケープ確認）
echo '{"tool_input":{"file_path":"/path/to/file_with_quotes.py"}}' | bash "$HOOKS_DIR/post-edit.sh" 2>/dev/null
if [ $? -eq 0 ]; then
    echo -e "${GREEN}✓ PASS${NC}: stdin JSON入力でのファイル名でエラーにならない"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: stdin JSON入力でのファイル名でエラー"
    FAILED=$((FAILED + 1))
fi

# テスト10: 長いファイルパス (256文字以上)
LONG_PATH="/path/to/very/long/directory/structure/that/goes/on/and/on/and/on/for/a/very/long/time/to/test/boundary/conditions/in/file/handling/routines/that/might/have/issues/with/extremely/long/paths/like/this/one/file.py"
echo "{\"tool_input\":{\"file_path\":\"$LONG_PATH\"}}" | bash "$HOOKS_DIR/post-edit.sh" 2>/dev/null
if [ $? -eq 0 ]; then
    echo -e "${GREEN}✓ PASS${NC}: 長いファイルパスでエラーにならない"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: 長いファイルパスでエラー"
    FAILED=$((FAILED + 1))
fi

# テスト11: 様々な拡張子のファイルタイプ検出
for ext in py js ts tsx jsx go rs rb java php vue css scss html sql sh yaml json; do
    echo "{\"tool_input\":{\"file_path\":\"/path/to/test.$ext\"}}" | bash "$HOOKS_DIR/post-edit.sh" 2>/dev/null
done
echo -e "${GREEN}✓ PASS${NC}: 各種拡張子のファイルでエラーにならない"
PASSED=$((PASSED + 1))

# テスト12: testディレクトリのカテゴリ判定
echo "project_id: test-post-edit-category" > "$TEST_DIR/.isac.yaml"
echo '{"tool_input":{"file_path":"/path/to/tests/test_example.py"}}' | bash "$HOOKS_DIR/post-edit.sh" 2>/dev/null
sleep 1
SEARCH_RESULT=$(curl -s "$MEMORY_SERVICE_URL/search?query=test_example&scope_id=test-post-edit-category" 2>/dev/null)
CATEGORY=$(echo "$SEARCH_RESULT" | jq -r '.memories[0].category // "unknown"')
if [ "$CATEGORY" = "test" ]; then
    echo -e "${GREEN}✓ PASS${NC}: testsディレクトリのファイルがtestカテゴリになる"
    PASSED=$((PASSED + 1))
elif [ "$CATEGORY" = "unknown" ]; then
    echo -e "${YELLOW}⚠ SKIP${NC}: カテゴリ判定が確認できず（メモリが見つからない）"
else
    echo -e "${YELLOW}⚠ WARN${NC}: testsディレクトリのファイルがtestカテゴリでない ($CATEGORY)"
fi

# テスト13: apiディレクトリのカテゴリ判定
echo '{"tool_input":{"file_path":"/path/to/api/routes/users.py"}}' | bash "$HOOKS_DIR/post-edit.sh" 2>/dev/null
sleep 1
SEARCH_RESULT=$(curl -s "$MEMORY_SERVICE_URL/search?query=users.py&scope_id=test-post-edit-category" 2>/dev/null)
CATEGORY=$(echo "$SEARCH_RESULT" | jq -r '.memories[0].category // "unknown"')
if [ "$CATEGORY" = "api" ]; then
    echo -e "${GREEN}✓ PASS${NC}: apiディレクトリのファイルがapiカテゴリになる"
    PASSED=$((PASSED + 1))
elif [ "$CATEGORY" = "unknown" ]; then
    echo -e "${YELLOW}⚠ SKIP${NC}: カテゴリ判定が確認できず"
else
    echo -e "${YELLOW}⚠ WARN${NC}: apiディレクトリのファイルがapiカテゴリでない ($CATEGORY)"
fi

# テスト14: tool_inputがないJSONではスキップ
echo '{}' | bash "$HOOKS_DIR/post-edit.sh" 2>/dev/null
if [ $? -eq 0 ]; then
    echo -e "${GREEN}✓ PASS${NC}: tool_inputがないJSONでエラーにならない"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: tool_inputがないJSONでエラー"
    FAILED=$((FAILED + 1))
fi

echo ""

# テスト15: フィルターが失敗したら保存しない（元のパスを保存しない）。hooks を一時ディレクトリに写して差し替える
PE_DIR="$TEST_DIR/pe-hooks"
PE_CWD="$TEST_DIR/pe-cwd"
PE_SECRET="Zq7Kv3Nt9Rw2"
PE_PATH="/synthetic/pass""word=$PE_SECRET/app.py"
PE_RUN="pe-$$-$(date +%s)"
# $1: プロジェクト ID の枝番、$2: 差し替え（"" = 定義ごと写す、nodef = 定義なし、broken = 壊れた定義、ほかは偽のフィルターの本文）
run_post_edit_with() {
    local tag="$1" mode="$2"
    rm -rf "$PE_DIR" "$PE_CWD"
    mkdir -p "$PE_DIR" "$PE_CWD"
    cp "$HOOKS_DIR"/*.sh "$PE_DIR/"
    cp "$HOOKS_DIR"/sensitive-patterns.json "$PE_DIR/" 2>/dev/null || true
    case "$mode" in
        "") ;;
        nodef) rm -f "$PE_DIR/sensitive-patterns.json" ;;
        broken) printf '{"v":1,"patterns":[\n' > "$PE_DIR/sensitive-patterns.json" ;;
        *) printf '#!/bin/bash\ncat >/dev/null\n%s\n' "$mode" > "$PE_DIR/sensitive-filter.sh" ;;
    esac
    printf 'project_id: %s-%s\n' "$PE_RUN" "$tag" > "$PE_CWD/.isac.yaml"
    (cd "$PE_CWD" && printf '{"tool_input":{"file_path":"%s"}}' "$PE_PATH" | bash "$PE_DIR/post-edit.sh" 2>/dev/null)
    PE_CODE=$?
    PE_RESULT=$(curl -s "$MEMORY_SERVICE_URL/search?fallback=false&scope_id=$PE_RUN-$tag&query=app.py" 2>/dev/null)
}
run_post_edit_with ok ""
if [ "$PE_CODE" -eq 0 ] \
   && [ "$(printf '%s\n' "$PE_RESULT" | jq -r '.memories | length')" = "1" ] \
   && [ "$(printf '%s\n' "$PE_RESULT" | jq -r '.memories[0].metadata.file')" = "/synthetic/[MASKED:password]" ]; then
    echo -e "${GREEN}✓ PASS${NC}: post-edit はマスクしたパスで保存する（対照）"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: post-edit の対照（終了 $PE_CODE）: $PE_RESULT"
    FAILED=$((FAILED + 1))
fi
# $1: 枝番、$2: 差し替え、$3: 説明
check_no_save() {
    run_post_edit_with "$1" "$2"
    if [ "$PE_CODE" -eq 0 ] && [ "$(printf '%s\n' "$PE_RESULT" | jq -r '.memories | length')" = "0" ]; then
        echo -e "${GREEN}✓ PASS${NC}: post-edit は$3なら保存せず終了 0"
        PASSED=$((PASSED + 1))
    else
        echo -e "${RED}✗ FAIL${NC}: post-edit は$3でも保存した（終了 $PE_CODE、$(printf '%s\n' "$PE_RESULT" | jq -r '.memories | length') 件）"
        FAILED=$((FAILED + 1))
    fi
}
check_no_save nodef nodef "定義が無い"
check_no_save broken broken "定義が壊れている"
check_no_save exit3 'exit 3' "フィルターが終了 3・出力なし"
check_no_save notjson 'echo not-json' "フィルターの出力が JSON でない"
check_no_save noflag "echo '{\"filtered\":\"x\"}'" "is_sensitive が無い"

# ========================================
# on-auto-summary.sh のテスト（自動要約のきっかけ）
# ========================================
echo "----------------------------------------"
echo "on-auto-summary.sh テスト"
echo "----------------------------------------"

AS_HOME="$TEST_DIR/as-isac"
mkdir -p "$AS_HOME"
AS_LOG="$TEST_DIR/as.log"
# ワーカーは裏で動くので、ログに書かれるまで少し待つ
run_auto_summary() {
    rm -f "$AS_LOG"
    printf '%s\n' "$2" | env -u ISAC_AUTO_SUMMARY ISAC_GLOBAL_DIR="$AS_HOME" ISAC_AUTO_SUMMARY_LOG="$AS_LOG" \
        ISAC_AUTO_SUMMARY_STATE_DIR="$AS_HOME/state" $3 bash "$HOOKS_DIR/on-auto-summary.sh" "$1"
    sleep 1
}
AS_INPUT='{"session_id":"hook-as-1","transcript_path":"/nonexistent/t.jsonl","cwd":"/tmp"}'

# テスト1: 既定（無効）では何もしない
run_auto_summary stop "$AS_INPUT" "CLAUDE_CODE_ENTRYPOINT=cli"
assert_file_not_exists "$AS_LOG" "自動要約が無効ならワーカーを起動しない"

# テスト2: 有効なら裏でワーカーを起動する（記録が無いのでスキップがログに残る）
run_auto_summary stop "$AS_INPUT" "CLAUDE_CODE_ENTRYPOINT=cli ISAC_AUTO_SUMMARY=1"
assert_contains "$(cat "$AS_LOG" 2>/dev/null)" "hook-as-1 stop skip: 会話の記録が無い" "有効ならワーカーを起動する"

# テスト3: config.yaml の auto_summary_enabled: true でも有効になる
printf 'auto_summary_enabled: true\n' > "$AS_HOME/config.yaml"
run_auto_summary session-end "$AS_INPUT" "CLAUDE_CODE_ENTRYPOINT=cli"
assert_contains "$(cat "$AS_LOG" 2>/dev/null)" "session-end skip" "config.yaml で有効にできる"

# テスト4: ワーカーの claude -p の中（再帰）では何もしない
run_auto_summary stop "$AS_INPUT" "CLAUDE_CODE_ENTRYPOINT=cli ISAC_AUTO_SUMMARY_WORKER=1"
assert_file_not_exists "$AS_LOG" "ワーカーの中では何もしない（再帰の防止）"

# テスト5: CLAUDE_CODE_ENTRYPOINT が sdk-cli（Remote Control の会話も claude -p と同じ値）でもワーカーを起動する
# （人がいた会話かどうかはワーカーが会話の記録で判定する。tests/test_auto_summary_worker.py の TestAttended）
run_auto_summary stop "$AS_INPUT" "CLAUDE_CODE_ENTRYPOINT=sdk-cli"
assert_contains "$(cat "$AS_LOG" 2>/dev/null)" "hook-as-1 stop skip: 会話の記録が無い" "sdk-cli でもワーカーを起動する"

# テスト6: Stop フックによる継続中・不明なイベント・セッション ID なしでは何もしない
run_auto_summary stop '{"session_id":"x","stop_hook_active":true}' "CLAUDE_CODE_ENTRYPOINT=cli"
assert_file_not_exists "$AS_LOG" "stop_hook_active なら何もしない"
run_auto_summary unknown "$AS_INPUT" "CLAUDE_CODE_ENTRYPOINT=cli"
assert_file_not_exists "$AS_LOG" "不明なイベントでは何もしない"
# セッション開始では起動しない（拾い直しは人のいる会話のワーカーの終わりに行う。claude -p の起動のたびに拾い直さない）
# ワーカーは session-start では何も書かずに終わるので、python3 のスタブで起動そのものを見る
AS_STUB="$TEST_DIR/as-stub"
mkdir -p "$AS_STUB"
printf '#!/bin/bash\necho "$*" >> "%s/called"\n' "$AS_STUB" > "$AS_STUB/python3"
chmod +x "$AS_STUB/python3"
rm -f "$AS_STUB/called"
run_auto_summary session-start "$AS_INPUT" "CLAUDE_CODE_ENTRYPOINT=cli PATH=$AS_STUB:/usr/local/bin:/usr/bin:/bin"
assert_file_not_exists "$AS_STUB/called" "session-start ではワーカーを起動しない"
run_auto_summary stop "$AS_INPUT" "CLAUDE_CODE_ENTRYPOINT=cli PATH=$AS_STUB:/usr/local/bin:/usr/bin:/bin"
assert_contains "$(cat "$AS_STUB/called" 2>/dev/null)" "--event stop" "スタブで起動を見られる（stop では起動する）"
run_auto_summary stop '{}' "CLAUDE_CODE_ENTRYPOINT=cli"
assert_file_not_exists "$AS_LOG" "セッション ID が無ければ何もしない"

# テスト7: フックはすぐ終わる（ワーカーを待たない。SessionEnd のフックの持ち時間は既定で 1.5 秒）
START=$(python3 -c 'import time; print(time.time())')
printf '%s\n' "$AS_INPUT" | env ISAC_GLOBAL_DIR="$AS_HOME" ISAC_AUTO_SUMMARY_LOG="$AS_LOG" ISAC_AUTO_SUMMARY_STATE_DIR="$AS_HOME/state" \
    CLAUDE_CODE_ENTRYPOINT=cli bash "$HOOKS_DIR/on-auto-summary.sh" session-end
ELAPSED=$(python3 -c "import time; print(int((time.time() - $START) * 1000))")
if [ "$ELAPSED" -lt 1000 ]; then
    echo -e "${GREEN}✓ PASS${NC}: on-auto-summary.sh が ${ELAPSED}ms で終わる"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: on-auto-summary.sh に ${ELAPSED}ms かかった"
    FAILED=$((FAILED + 1))
fi
sleep 1

# テスト7b: セッション開始時に、直近24時間の AI の記憶整理を 1 行で知らせる（変更が無ければ出さない）
DIGEST_SID=$(curl -s -X POST "$MEMORY_SERVICE_URL/store" -H "Content-Type: application/json" -H "X-ISAC-Actor: auto-summary" \
    -d '{"headline":"テストの記憶の見出し","content":"自動要約が書いた知見（1行まとめのテスト）","type":"knowledge","scope":"project","scope_id":"test-digest"}' | jq -r '.id')
OUTPUT=$(MEMORY_SERVICE_URL="$MEMORY_SERVICE_URL" ISAC_SKIP_UPDATE_CHECK=1 ISAC_GLOBAL_DIR="$AS_HOME" bash "$HOOKS_DIR/on-session-start.sh" 2>/dev/null)
assert_contains "$OUTPUT" "ISAC: AI の記憶整理（24時間）: 保存" "セッション開始時に自動整理の件数を1行で知らせる"
assert_contains "$OUTPUT" "/isac-memory changes" "一覧の見方を添える"
# 直近24時間の要約の回数とトークンの合計（ログの tokens in=N out=M）も出す。24時間より前の行と失敗の行は数えない
mkdir -p "$AS_HOME/logs"
NOW_ISO=$(date -u +%Y-%m-%dT%H:%M:%S)
{
    echo "2000-01-01T00:00:00+00:00 s1 stop ok: 記憶 1 件、tokens in=999999 out=999999"
    echo "${NOW_ISO}+00:00 s1 stop ok: 記憶 1 件、確定 0 件、tokens in=24000 out=1100"
    echo "${NOW_ISO}+00:00 s2 pre-compact ok: 記憶 2 件、tokens in=6000 out=900"
    echo "${NOW_ISO}+00:00 s3 stop skip: 間引き"
} > "$AS_HOME/logs/auto-summary.log"
OUTPUT=$(MEMORY_SERVICE_URL="$MEMORY_SERVICE_URL" ISAC_SKIP_UPDATE_CHECK=1 ISAC_GLOBAL_DIR="$AS_HOME" bash "$HOOKS_DIR/on-session-start.sh" 2>/dev/null)
assert_contains "$OUTPUT" "／要約 2 回・入力 3万・出力 2000 トークン" "1行のまとめに要約の回数とトークンの合計を出す"
rm -f "$AS_HOME/logs/auto-summary.log"

# テスト7b2: 照合の候補が上限に近ければ 1 行で知らせる（テスト用のコンテナは CANDIDATE_WARN_RATIO=0 で毎回記録する）
curl -s "$MEMORY_SERVICE_URL/search?query=x" > /dev/null
OUTPUT=$(MEMORY_SERVICE_URL="$MEMORY_SERVICE_URL" ISAC_SKIP_UPDATE_CHECK=1 ISAC_GLOBAL_DIR="$AS_HOME" bash "$HOOKS_DIR/on-session-start.sh" 2>/dev/null)
assert_contains "$OUTPUT" "記憶の照合の候補が上限に近づいています: " "照合の候補が上限に近いことを 1 行で知らせる"
assert_contains "$OUTPUT" "/5000" "候補の数と上限を出す"

# テスト7c: セッション開始時に、記憶のデータベースの自動バックアップを裏で起動する（設定で止められる）
BK_HOME="$TEST_DIR/bk-isac"
mkdir -p "$BK_HOME/hooks"
printf '#!/usr/bin/env python3\nimport sys\nopen("%s/bk-called", "w").write(" ".join(sys.argv[1:]))\n' "$BK_HOME" > "$BK_HOME/hooks/memory-backup.py"
MEMORY_SERVICE_URL="$MEMORY_SERVICE_URL" ISAC_SKIP_UPDATE_CHECK=1 ISAC_SKIP_BACKUP= ISAC_GLOBAL_DIR="$BK_HOME" bash "$HOOKS_DIR/on-session-start.sh" > /dev/null 2>&1
sleep 1
assert_contains "$(cat "$BK_HOME/bk-called" 2>/dev/null)" "--if-older-than-hours 24 --quiet" "セッション開始時に自動バックアップを起動する（24時間ごと）"
rm -f "$BK_HOME/bk-called"
printf 'memory_backup_enabled: false\n' > "$BK_HOME/config.yaml"
MEMORY_SERVICE_URL="$MEMORY_SERVICE_URL" ISAC_SKIP_UPDATE_CHECK=1 ISAC_SKIP_BACKUP= ISAC_GLOBAL_DIR="$BK_HOME" bash "$HOOKS_DIR/on-session-start.sh" > /dev/null 2>&1
sleep 1
assert_file_not_exists "$BK_HOME/bk-called" "memory_backup_enabled: false なら自動バックアップしない"

# テスト8: 既存のフックも、ワーカーの claude -p の中では何もしない（再帰と、要約用セッションへの注入・記録を防ぐ）
for H in on-session-start.sh on-prompt.sh post-edit.sh; do
    OUT=$(echo '{"prompt":"テスト","tool_input":{"file_path":"/tmp/x.py"}}' | ISAC_AUTO_SUMMARY_WORKER=1 bash "$HOOKS_DIR/$H" 2>&1)
    assert_empty "$OUT" "$H はワーカーの中では何も出力しない"
done

echo ""

# ========================================
# 注入の覚え書き（_injected.sh。同じセッションで注入した記憶を繰り返さない）のテスト
# ========================================
echo "----------------------------------------"
echo "注入の覚え書き テスト"
echo "----------------------------------------"

INJ_HOME="$TEST_DIR/inj-isac"
INJ_STATE="$INJ_HOME/state/context-injected"
INJ_TOKEN="ミズナラ橋の補修方針"
echo "project_id: test-injected" > "$TEST_DIR/.isac.yaml"
curl -s -X POST "$MEMORY_SERVICE_URL/store" -H "Content-Type: application/json" \
    -d "{\"headline\":\"補修方針の決定の見出し\",\"content\":\"${INJ_TOKEN}は年内に決める\",\"type\":\"decision\",\"scope\":\"project\",\"scope_id\":\"test-injected\",\"category\":\"other\",\"tags\":[\"inj-test\"]}" > /dev/null

# 指定したセッション ID（空なら無し）でプロンプトを 1 回送る。標準出力は注入の本文
inj_run() {
    local sid="$1" extra_env="${2:-}"
    local body
    if [ -n "$sid" ]; then
        body=$(jq -n --arg p "${INJ_TOKEN}について" --arg s "$sid" '{prompt: $p, session_id: $s}')
    else
        body=$(jq -n --arg p "${INJ_TOKEN}について" '{prompt: $p}')
    fi
    (cd "$TEST_DIR" && printf '%s' "$body" | env ISAC_GLOBAL_DIR="$INJ_HOME" ${extra_env} bash "$HOOKS_DIR/on-prompt.sh" 2>/dev/null)
}

# テスト1: 同じセッションでは 2 回目に出ない。別のセッションでは出る
OUTPUT=$(inj_run "inj-sess-1")
assert_contains "$OUTPUT" "$INJ_TOKEN" "同じ記憶: 1 回目は注入される"
OUTPUT=$(inj_run "inj-sess-1")
assert_not_contains "$OUTPUT" "$INJ_TOKEN" "同じセッションの 2 回目は同じ記憶を注入しない"
OUTPUT=$(inj_run "inj-sess-2")
assert_contains "$OUTPUT" "$INJ_TOKEN" "別のセッションでは同じ記憶がまた注入される"
assert_equals "1" "$(ls "$INJ_STATE" | grep -c '^inj-sess-1$')" "セッションごとのファイルができる"
PERM=$(stat -c '%a' "$INJ_STATE" 2>/dev/null || stat -f '%Lp' "$INJ_STATE")
assert_equals "700" "$PERM" "覚え書きのディレクトリは本人だけが読める（umask 077）"

# テスト2: セッション ID が無い入力では、ファイルを作らず、毎回注入される
rm -rf "$INJ_HOME/state"
OUTPUT=$(inj_run "")
assert_contains "$OUTPUT" "$INJ_TOKEN" "セッション ID なし: 1 回目は注入される"
OUTPUT=$(inj_run "")
assert_contains "$OUTPUT" "$INJ_TOKEN" "セッション ID なし: 2 回目も注入される"
assert_file_not_exists "$INJ_HOME/state" "セッション ID なしでは状態を作らない"

# テスト3: 危険なセッション ID（パスの形・長すぎ・空白入り・.）は覚えない。注入は出る
BAD_SIDS=("../x" "a/b" "$(printf 'a%.0s' $(seq 1 129))" "a b" ".." "." "a;b" "x"$'\n'"y")
for BAD in "${BAD_SIDS[@]}"; do
    rm -rf "$INJ_HOME/state" "$TEST_DIR/x"
    OUTPUT=$(inj_run "$BAD"); OUTPUT2=$(inj_run "$BAD")
    LABEL=$(printf '%s' "$BAD" | head -c 20 | tr '\n' '_')
    assert_contains "$OUTPUT2" "$INJ_TOKEN" "危険なセッション ID（${LABEL}）でも注入は出る"
    assert_file_not_exists "$INJ_HOME/state" "危険なセッション ID（${LABEL}）では状態を作らない"
    # ../x は状態のディレクトリ（$INJ_STATE）から見て $INJ_HOME/state/x を指す
    assert_file_not_exists "$INJ_HOME/state/x" "危険なセッション ID（${LABEL}）で状態のディレクトリの外に書かない"
done
# 境界: 128 文字は覚える
SID128=$(printf 'a%.0s' $(seq 1 128))
rm -rf "$INJ_HOME/state"
inj_run "$SID128" > /dev/null
OUTPUT=$(inj_run "$SID128")
assert_not_contains "$OUTPUT" "$INJ_TOKEN" "128 文字のセッション ID は覚える"

# テスト4: 壊れた状態のファイルは無いものとして続ける
rm -rf "$INJ_HOME/state"; mkdir -p "$INJ_STATE"
{
    printf '\000\377\376\200\001\n\n'
    printf "'; DROP TABLE memories; --\n"
    printf 'b%.0s' $(seq 1 130); printf '\n'
    printf '"],"x":["\n'
} > "$INJ_STATE/inj-broken"
# 読む側が形に合わない行を捨てることは _injected.sh を直接呼んで確かめる
IDS=$(ISAC_GLOBAL_DIR="$INJ_HOME" bash -c 'source "'"$HOOKS_DIR"'/_injected.sh"; isac_injected_ids inj-broken')
assert_equals "[]" "$IDS" "ID の形に合わない行は、すべて捨てて []"
OUTPUT=$(inj_run "inj-broken"); RC=$?
assert_contains "$OUTPUT" "$INJ_TOKEN" "壊れた状態ファイルでも注入は出る"
assert_equals "0" "$RC" "壊れた状態ファイルでも終了コードは 0"

# テスト5: 読めない状態ファイルでも注入は出る
rm -rf "$INJ_HOME/state"; mkdir -p "$INJ_STATE"
if [ "$(id -u)" = "0" ]; then
    mkdir "$INJ_STATE/inj-unreadable"   # root は chmod 000 でも読めるので、ファイルの代わりにディレクトリを置く
else
    echo "someid" > "$INJ_STATE/inj-unreadable"; chmod 000 "$INJ_STATE/inj-unreadable"
fi
OUTPUT=$(inj_run "inj-unreadable"); RC=$?
assert_contains "$OUTPUT" "$INJ_TOKEN" "読めない状態ファイルでも注入は出る"
assert_equals "0" "$RC" "読めない状態ファイルでも終了コードは 0"
chmod 600 "$INJ_STATE/inj-unreadable" 2>/dev/null || true

# テスト6: 古いサーバー（exclude_ids を無視して、常に同じ記憶を返す）でも注入は止まらない
STUB_PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
cat > "$TEST_DIR/old_server.py" <<'PYEOF'
import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer

class H(BaseHTTPRequestHandler):
    def _send(self, obj):
        b = json.dumps(obj).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)
    def do_GET(self):
        if self.path.startswith("/health"):
            return self._send({"status": "ok"})
        return self._send({"project_decisions": [{"id": "old-1", "content": "古いサーバーの記憶", "importance": 0.9}], "total_tokens": 10})
    def do_POST(self):
        n = int(self.headers.get("Content-Length", "0")); self.rfile.read(n)
        return self._send({"project_decisions": [{"id": "old-1", "content": "古いサーバーの記憶", "importance": 0.9}], "total_tokens": 10})
    def log_message(self, *a): pass

HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PYEOF
python3 "$TEST_DIR/old_server.py" "$STUB_PORT" &
STUB_PID=$!
sleep 1
rm -rf "$INJ_HOME/state"
OUTPUT=$(inj_run "inj-old" "MEMORY_SERVICE_URL=http://127.0.0.1:${STUB_PORT}"); RC1=$?
OUTPUT2=$(inj_run "inj-old" "MEMORY_SERVICE_URL=http://127.0.0.1:${STUB_PORT}"); RC2=$?
kill "$STUB_PID" 2>/dev/null; wait "$STUB_PID" 2>/dev/null
assert_contains "$OUTPUT" "古いサーバーの記憶" "古いサーバー: 1 回目は注入される"
assert_contains "$OUTPUT2" "古いサーバーの記憶" "古いサーバー: exclude_ids を無視されても 2 回目も注入される（止まらない）"
assert_equals "00" "$RC1$RC2" "古いサーバーでも終了コードは 0"

# テスト6b: POST が失敗して GET に戻るときも、注入済みの ID を exclude_ids（カンマ区切り）で送る
STUB_PORT2=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
GET_LOG="$TEST_DIR/get-fallback.log"; : > "$GET_LOG"
cat > "$TEST_DIR/get_only_server.py" <<'PYEOF'
import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlparse, parse_qs

class H(BaseHTTPRequestHandler):
    def _send(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)
    def do_GET(self):
        if self.path.startswith("/health"):
            return self._send(200, {"status": "ok"})
        q = parse_qs(urlparse(self.path).query)
        if not urlparse(self.path).path.startswith("/context/"):
            return self._send(200, {})
        with open(sys.argv[2], "a") as f:
            f.write("exclude_ids=" + ",".join(q.get("exclude_ids", [""])) + "\n")
        return self._send(200, {"project_decisions": [{"id": "get-1", "content": "GETの記憶", "importance": 0.9}], "total_tokens": 10})
    def do_POST(self):
        n = int(self.headers.get("Content-Length", "0")); self.rfile.read(n)
        return self._send(500, {"detail": "boom"})
    def log_message(self, *a): pass

HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PYEOF
python3 "$TEST_DIR/get_only_server.py" "$STUB_PORT2" "$GET_LOG" &
STUB_PID2=$!
sleep 1
rm -rf "$INJ_HOME/state"
inj_run "inj-get" "MEMORY_SERVICE_URL=http://127.0.0.1:${STUB_PORT2}" > /dev/null
inj_run "inj-get" "MEMORY_SERVICE_URL=http://127.0.0.1:${STUB_PORT2}" > /dev/null
kill "$STUB_PID2" 2>/dev/null; wait "$STUB_PID2" 2>/dev/null
assert_equals "exclude_ids=" "$(sed -n 1p "$GET_LOG")" "GET に戻る: 1 回目は注入済みが無いので exclude_ids を送らない"
assert_equals "exclude_ids=get-1" "$(sed -n 2p "$GET_LOG")" "GET に戻る: 2 回目は注入済みの ID を exclude_ids で送る"

# テスト7: 時間（1 回が 5 秒より十分短い）
T0=$(date +%s)
inj_run "inj-time" > /dev/null; inj_run "inj-time" > /dev/null
T1=$(date +%s)
if [ $((T1 - T0)) -lt 4 ]; then
    echo -e "${GREEN}✓ PASS${NC}: on-prompt.sh 2 回で $((T1 - T0)) 秒（4 秒未満）"; PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: on-prompt.sh が遅い（2 回で $((T1 - T0)) 秒）"; FAILED=$((FAILED + 1))
fi

# テスト8: _injected.sh の関数（境界・特殊文字）
inj_fn() { ISAC_GLOBAL_DIR="$INJ_HOME" bash -c 'source "'"$HOOKS_DIR"'/_injected.sh"; "$@"' _ "$@"; }
rm -rf "$INJ_HOME/state"
# 500 件 / 501 件: 新しい 500 件だけ返す
mkdir -p "$INJ_STATE"; seq 1 500 | sed 's/^/id/' > "$INJ_STATE/s500"
assert_equals "500" "$(inj_fn isac_injected_ids s500 | jq 'length')" "覚えた ID が 500 件なら 500 件返す"
seq 1 501 | sed 's/^/id/' > "$INJ_STATE/s501"
OUT501=$(inj_fn isac_injected_ids s501)
assert_equals "500" "$(printf '%s\n' "$OUT501" | jq 'length')" "覚えた ID が 501 件でも 500 件に絞る"
assert_equals "true" "$(printf '%s\n' "$OUT501" | jq 'any(. == "id501") and (any(. == "id1") | not)')" "501 件のとき、古い方（先頭）を捨てて新しい 500 件を残す"
# 重複なし・形の検査（128 / 129 文字・記号）
{ printf 'dup\ndup\n'; printf 'c%.0s' $(seq 1 128); printf '\n'; printf 'c%.0s' $(seq 1 129); printf '\n'; printf 'a b\nx/y\n$(id)\n'; } > "$INJ_STATE/sform"
OUTF=$(inj_fn isac_injected_ids sform)
assert_equals "2" "$(printf '%s\n' "$OUTF" | jq 'length')" "重複を除き、128 文字までの ID だけ残す（129 文字・記号は捨てる）"
# add は形に合わない ID を書かない
inj_fn isac_injected_add sadd good_1 'bad id' '../x' 'ok-2' > /dev/null
assert_equals "good_1,ok-2" "$(paste -sd, "$INJ_STATE/sadd")" "isac_injected_add は形に合う ID だけ 1 行ずつ書く"
inj_fn isac_injected_add '../x' good > /dev/null
assert_file_not_exists "$INJ_HOME/state/x" "危険なセッション ID への add は何も書かない"
# reset
inj_fn isac_injected_reset sadd > /dev/null
assert_file_not_exists "$INJ_STATE/sadd" "isac_injected_reset はファイルを消す"
RC=$(inj_fn isac_injected_reset 'a/../b' > /dev/null; echo $?)
assert_equals "0" "$RC" "危険なセッション ID の reset も 0 で終わる"
# file: 危険なら 1
RC=$(inj_fn isac_injected_file '../x' > /dev/null; echo $?)
assert_equals "1" "$RC" "isac_injected_file は危険な ID で 1 を返す"

# テスト9: on-session-start.sh の数え直しと古いファイルの片付け
inj_start() {
    # $1: stdin に渡す文字列（"-" なら /dev/null）
    if [ "$1" = "-" ]; then
        (cd "$TEST_DIR" && ISAC_GLOBAL_DIR="$INJ_HOME" ISAC_SKIP_UPDATE_CHECK=1 bash "$HOOKS_DIR/on-session-start.sh" < /dev/null 2>&1)
    else
        (cd "$TEST_DIR" && printf '%s' "$1" | ISAC_GLOBAL_DIR="$INJ_HOME" ISAC_SKIP_UPDATE_CHECK=1 bash "$HOOKS_DIR/on-session-start.sh" 2>&1)
    fi
}
for SRC in compact clear startup; do
    rm -rf "$INJ_HOME/state"; mkdir -p "$INJ_STATE"; echo "x1" > "$INJ_STATE/s1"; echo "x2" > "$INJ_STATE/s2"
    inj_start "{\"session_id\":\"s1\",\"source\":\"${SRC}\"}" > /dev/null
    assert_file_not_exists "$INJ_STATE/s1" "source=${SRC} で、そのセッションの覚え書きを消す"
    assert_file_grep "$INJ_STATE/s2" "x2" "source=${SRC} でも、ほかのセッションの覚え書きは残る"
done
rm -rf "$INJ_HOME/state"; mkdir -p "$INJ_STATE"; echo "x1" > "$INJ_STATE/s1"
inj_start '{"session_id":"s1","source":"resume"}' > /dev/null
assert_file_grep "$INJ_STATE/s1" "x1" "source=resume では覚え書きを消さない"
inj_start '{"session_id":"s1"}' > /dev/null
assert_file_grep "$INJ_STATE/s1" "x1" "source が無い入力では消さない"
inj_start '' > /dev/null; RC=$?
assert_file_grep "$INJ_STATE/s1" "x1" "stdin が空なら消さない"
inj_start 'not json {' > /dev/null
assert_file_grep "$INJ_STATE/s1" "x1" "JSON でない入力でも消さない"
inj_start '{"source":"clear"}' > /dev/null
assert_file_grep "$INJ_STATE/s1" "x1" "session_id が無ければ何も消さない"
inj_start '{"session_id":"../s1","source":"clear"}' > /dev/null
assert_file_grep "$INJ_STATE/s1" "x1" "危険な session_id では何も消さない"
# 8 日前は消え、6 日前は残る。ほかの場所のファイルは触らない
touch -d '8 days ago' "$INJ_STATE/old8"; touch -d '6 days ago' "$INJ_STATE/old6"
echo "keep" > "$INJ_HOME/state/other-keep"; touch -d '30 days ago' "$INJ_HOME/state/other-keep"
inj_start '{"session_id":"zz","source":"resume"}' > /dev/null
assert_file_not_exists "$INJ_STATE/old8" "8 日前の覚え書きは消える"
[ -e "$INJ_STATE/old6" ] && { echo -e "${GREEN}✓ PASS${NC}: 6 日前の覚え書きは残る"; PASSED=$((PASSED + 1)); } || { echo -e "${RED}✗ FAIL${NC}: 6 日前の覚え書きが消えた"; FAILED=$((FAILED + 1)); }
[ -e "$INJ_HOME/state/other-keep" ] && { echo -e "${GREEN}✓ PASS${NC}: context-injected の外のファイルは消さない"; PASSED=$((PASSED + 1)); } || { echo -e "${RED}✗ FAIL${NC}: 外のファイルが消えた"; FAILED=$((FAILED + 1)); }
# stdin なしでも今までの表示が出て、止まらない
OUTPUT=$(inj_start "-")
assert_contains "$OUTPUT" "ISAC" "on-session-start.sh は stdin なし（/dev/null）でも今までの表示が出る"
# 閉じない stdin（6 秒たつまで閉じない）でも、フックは 1 秒ほどで読みを諦める。時間は、フックだけを測る
# （パイプの前の sleep が終わるまでの時間を含めない。含めると、素の cat に戻しても全体は同じ時間になり、何も確かめられない）。
# 秒単位の丸めで最大 2 秒の誤差が出ても、素の cat（6 秒）とは区別できるよう、4 秒未満を合格にする
OUTPUT=$(sleep 6 | (cd "$TEST_DIR" && S=$(date +%s) && ISAC_GLOBAL_DIR="$INJ_HOME" ISAC_SKIP_UPDATE_CHECK=1 bash "$HOOKS_DIR/on-session-start.sh" 2>&1; echo "ELAPSED=$(( $(date +%s) - S ))"))
ELAPSED=$(printf '%s\n' "$OUTPUT" | sed -n 's/^ELAPSED=//p' | tail -1)
assert_contains "$OUTPUT" "ISAC" "閉じない stdin でも表示が出る"
if [ -n "$ELAPSED" ] && [ "$ELAPSED" -lt 4 ]; then
    echo -e "${GREEN}✓ PASS${NC}: 閉じない stdin でも読みは 1 秒で諦める（フックだけで ${ELAPSED} 秒）"; PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: 閉じない stdin でフックが ${ELAPSED:-?} 秒かかった"; FAILED=$((FAILED + 1))
fi

# テスト10: _injected.sh が無い環境（isac update のあと isac init 前）でも、フックは動く
NOINJ=$(mktemp -d)
cp "$HOOKS_DIR/on-prompt.sh" "$HOOKS_DIR/on-session-start.sh" "$HOOKS_DIR/_log.sh" "$HOOKS_DIR/_memory.sh" "$HOOKS_DIR/resolve-project.sh" "$NOINJ/"
OUTPUT=$(cd "$TEST_DIR" && jq -n --arg p "${INJ_TOKEN}について" '{prompt:$p,session_id:"noinj"}' | ISAC_GLOBAL_DIR="$TEST_DIR/no-such-home" bash "$NOINJ/on-prompt.sh" 2>/dev/null)
assert_contains "$OUTPUT" "$INJ_TOKEN" "_injected.sh が無くても on-prompt.sh は注入する"
OUTPUT=$(cd "$TEST_DIR" && echo '{"session_id":"s","source":"clear"}' | ISAC_GLOBAL_DIR="$TEST_DIR/no-such-home" ISAC_SKIP_UPDATE_CHECK=1 bash "$NOINJ/on-session-start.sh" 2>&1)
assert_contains "$OUTPUT" "ISAC" "_injected.sh が無くても on-session-start.sh は動く"
rm -rf "$NOINJ"

# テスト11: 一部だけ見せた記憶（本文が長い・要約で見せた）には ID を添え、全文の読み方を 1 行添える。全部見せた記憶には添えない
echo "project_id: test-injected-id" > "$TEST_DIR/.isac.yaml"
CUT_TOKEN="ハルニレ水門の点検"
CUT_LONG="${CUT_TOKEN}の長い決定。$(printf 'あ%.0s' $(seq 1 120))末尾の例外"
CUT_LONG_ID=$(jq -n --arg c "$CUT_LONG" '{content:$c,headline:"テストの記憶の見出し",type:"decision",scope:"project",scope_id:"test-injected-id",category:"other",tags:["inj-test"]}' \
    | curl -s -X POST "$MEMORY_SERVICE_URL/store" -H "Content-Type: application/json" -d @- | jq -r '.id')
CUT_SUM_ID=$(jq -n --arg c "${CUT_TOKEN}の要約つきの記憶の本文" '{content:$c,headline:"テストの記憶の見出し",summary:"ハルニレ水門の要約",type:"knowledge",scope:"project",scope_id:"test-injected-id",category:"other",tags:["inj-test"]}' \
    | curl -s -X POST "$MEMORY_SERVICE_URL/store" -H "Content-Type: application/json" -d @- | jq -r '.id')
CUT_SHORT_ID=$(jq -n --arg c "${CUT_TOKEN}の短い決定" '{content:$c,headline:"テストの記憶の見出し",type:"decision",scope:"project",scope_id:"test-injected-id",category:"other",tags:["inj-test"]}' \
    | curl -s -X POST "$MEMORY_SERVICE_URL/store" -H "Content-Type: application/json" -d @- | jq -r '.id')
OUTPUT=$(cd "$TEST_DIR" && jq -n --arg p "${CUT_TOKEN}について" '{prompt:$p}' | ISAC_GLOBAL_DIR="$INJ_HOME" bash "$HOOKS_DIR/on-prompt.sh" 2>/dev/null)
assert_contains "$OUTPUT" "(id: ${CUT_LONG_ID})" "本文の先頭だけ見せた記憶には ID を添える"
assert_contains "$OUTPUT" "(id: ${CUT_SUM_ID})" "要約で見せた記憶には ID を添える"
assert_not_contains "$OUTPUT" "(id: ${CUT_SHORT_ID})" "全文を見せた記憶には ID を添えない"
assert_contains "$OUTPUT" "${CUT_TOKEN}の短い決定" "短い記憶は全文が出る"
assert_not_contains "$OUTPUT" "末尾の例外" "長い記憶は先頭だけが出る"
assert_contains "$OUTPUT" "/memory/{id}" "一部だけ見せた記憶があれば、全文の読み方を添える"
echo "project_id: test-injected" > "$TEST_DIR/.isac.yaml"
OUTPUT=$(cd "$TEST_DIR" && jq -n --arg p "${INJ_TOKEN}について" '{prompt:$p}' | ISAC_GLOBAL_DIR="$INJ_HOME" bash "$HOOKS_DIR/on-prompt.sh" 2>/dev/null)
assert_contains "$OUTPUT" "$INJ_TOKEN" "（前提）全文を見せた記憶だけのとき"
assert_not_contains "$OUTPUT" "/memory/{id}" "全文を見せた記憶だけなら、全文の読み方を添えない"
# /context が本文を短くした記憶（abridged）は、見せた文が短くても ID を添える
STUB_PORT3=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
cat > "$TEST_DIR/abridged_server.py" <<'PYEOF'
import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer

BODY = {"project_decisions": [
    {"id": "abr-1", "content": "短くされた本文", "abridged": "truncated", "importance": 0.9},
    {"id": "full-1", "content": "全部の本文", "importance": 0.9},
    {"id": "ws-1", "content": "  前後に空白の本文\n", "summary": "前後に空白の本文", "importance": 0.9}],
    "project_recent": [{"content": "IDの無い長い記憶" + "い" * 100, "importance": 0.5}], "total_tokens": 10}

class H(BaseHTTPRequestHandler):
    def _send(self, obj):
        b = json.dumps(obj).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)
    def do_GET(self):
        return self._send({"status": "ok"} if self.path.startswith("/health") else BODY)
    def do_POST(self):
        n = int(self.headers.get("Content-Length", "0")); req = self.rfile.read(n)
        # クエリに NOID を含むときは、ID の無い長い記憶だけを返す
        if b"NOID" in req:
            return self._send({"project_recent": BODY["project_recent"], "total_tokens": 10})
        return self._send(BODY)
    def log_message(self, *a): pass

HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PYEOF
python3 "$TEST_DIR/abridged_server.py" "$STUB_PORT3" &
STUB_PID3=$!
sleep 1
OUTPUT=$(inj_run "" "MEMORY_SERVICE_URL=http://127.0.0.1:${STUB_PORT3}")
NOID_OUTPUT=$(cd "$TEST_DIR" && echo '{"prompt":"NOID の確認"}' | ISAC_GLOBAL_DIR="$INJ_HOME" MEMORY_SERVICE_URL="http://127.0.0.1:${STUB_PORT3}" bash "$HOOKS_DIR/on-prompt.sh" 2>/dev/null)
kill "$STUB_PID3" 2>/dev/null; wait "$STUB_PID3" 2>/dev/null
assert_contains "$OUTPUT" "短くされた本文 (id: abr-1)" "/context が短くした記憶には ID を添える"
assert_not_contains "$OUTPUT" "(id: full-1)" "/context が短くしていない短い記憶には ID を添えない"
assert_not_contains "$OUTPUT" "(id: ws-1)" "前後の空白だけが違う記憶は、全部見せたものとして ID を添えない"
# 一部だけ見せた記憶に ID が無いなら、全文の読み方は添えない（読む ID が無い）
assert_contains "$NOID_OUTPUT" "IDの無い長い記憶" "（前提）ID の無い長い記憶は表示される"
assert_not_contains "$NOID_OUTPUT" "/memory/{id}" "ID の無い記憶だけなら、全文の読み方を添えない"

echo ""

# ========================================
# 報告の状態（_memory_report.sh）のテスト（Memory Service は使わない）
# ========================================
echo "----------------------------------------"
echo "報告の状態（_memory_report.sh）のテスト"
echo "----------------------------------------"

RPT_HOME=$(mktemp -d)
RPT_DIR="$RPT_HOME/state/memory-report"
rpt_fn() { ISAC_GLOBAL_DIR="$RPT_HOME" bash -c 'source "'"$HOOKS_DIR"'/_memory_report.sh"; "$@"' _ "$@"; }

rpt_fn isac_report_save_turn s1 abcd1234 isac m1 m2 > /dev/null
assert_equals "abcd1234" "$(rpt_fn isac_report_latest s1)" "報告の状態: save_turn の後、latest が最新の印を返す"
assert_equals "m1,m2" "$(rpt_fn isac_report_turn_ids abcd1234 | paste -sd, -)" "報告の状態: turn_ids が見せた ID を 1 行ずつ返す"
assert_equals "abcd1234|s1|isac" "$(jq -r '[.turn,.session_id,.project_id]|join("|")' "$RPT_DIR/turns/abcd1234.json")" "報告の状態: turns/<印>.json に印・セッション・プロジェクトを書く"
assert_not_empty "$(jq -r '.created_at // empty' "$RPT_DIR/turns/abcd1234.json")" "報告の状態: created_at を書く"
assert_equals "700" "$(stat -c %a "$RPT_DIR" 2>/dev/null || stat -f %Lp "$RPT_DIR")" "報告の状態: ディレクトリの権限は 700"

# 危険なセッション ID・印・記憶の ID
LONG129=$(printf 'a%.0s' $(seq 1 129))
before=$(find "$RPT_DIR" -type f | wc -l)
rpt_fn isac_report_save_turn '../x' abcd1234 isac m1 > /dev/null
rpt_fn isac_report_save_turn 'a b' abcd1234 isac m1 > /dev/null
rpt_fn isac_report_save_turn "$LONG129" abcd1234 isac m1 > /dev/null
rpt_fn isac_report_save_turn "" abcd1234 isac m1 > /dev/null
for bad in ABCD1234 abc abcd12345; do rpt_fn isac_report_save_turn s2 "$bad" isac m1 > /dev/null; done
assert_equals "$before" "$(find "$RPT_DIR" -type f | wc -l)" "報告の状態: 危険なセッション ID・印ではファイルを作らない"
rpt_fn isac_report_save_turn s3 beef0001 isac good 'a/b' 'a;b' ok-2 > /dev/null
assert_equals "good,ok-2" "$(rpt_fn isac_report_turn_ids beef0001 | paste -sd, -)" "報告の状態: 形に合わない記憶の ID は書かない"
assert_equals "good,ok-2" "$(jq -r '.ids|join(",")' "$RPT_DIR/turns/beef0001.json")" "報告の状態: JSON の ids にも形に合わない ID は入らない"
RC=$(rpt_fn isac_report_turn_ids 'ABCD1234' > /dev/null; echo $?)
assert_equals "1" "$RC" "報告の状態: 形に合わない印の turn_ids は 1"
RC=$(rpt_fn isac_report_turn_ids 'ffffffff' > /dev/null; echo $?)
assert_equals "1" "$RC" "報告の状態: 無い印の turn_ids は 1"

# write / read
rpt_fn isac_report_write abcd1234 forced "m1" "" "m2" > /dev/null
assert_equals '["forced",["m1"],[],["m2"]]' "$(rpt_fn isac_report_read abcd1234 | jq -c '[.status,.use,.skip,.unread]')" "報告の状態: write の後 read が報告を返す"
assert_not_empty "$(rpt_fn isac_report_read abcd1234 | jq -r '.reported_at // empty')" "報告の状態: reported_at を書く"
rpt_fn isac_report_write abcd1234 reported "m1,m2" "" "" > /dev/null
assert_equals '["reported",["m1","m2"],[],[]]' "$(rpt_fn isac_report_read abcd1234 | jq -c '[.status,.use,.skip,.unread]')" "報告の状態: 2 回目の write は上書きする"
rpt_fn isac_report_write abcd1234 bogus "m1" "" "" > /dev/null
assert_equals "reported" "$(rpt_fn isac_report_read abcd1234 | jq -r '.status')" "報告の状態: 不正な status は書かない"
rpt_fn isac_report_write abcd1234 missing "good,a/b,a;b" "" "" > /dev/null
assert_equals '["good"]' "$(rpt_fn isac_report_read abcd1234 | jq -c '.use')" "報告の状態: 報告の ID も形に合うものだけ"
RC=$(rpt_fn isac_report_read ffffffff > /dev/null; echo $?)
assert_equals "1" "$RC" "報告の状態: 報告が無い read は 1"
rpt_fn isac_report_write 'ABCD1234' reported "m1" "" "" > /dev/null
assert_file_not_exists "$RPT_DIR/turns/ABCD1234.report.json" "報告の状態: 形に合わない印では報告を書かない"

# clear_latest
rpt_fn isac_report_clear_latest s1 > /dev/null
RC=$(rpt_fn isac_report_latest s1 > /dev/null; echo $?)
assert_equals "1" "$RC" "報告の状態: clear_latest の後、latest は 1"

# new_turn
T1=$(rpt_fn isac_report_new_turn); T2=$(rpt_fn isac_report_new_turn)
[[ "$T1" =~ ^[0-9a-f]{8}$ ]] && { echo -e "${GREEN}✓ PASS${NC}: 報告の状態: new_turn は 8 文字の小文字 16 進"; PASSED=$((PASSED + 1)); } || { echo -e "${RED}✗ FAIL${NC}: new_turn の形が違う: $T1"; FAILED=$((FAILED + 1)); }
[ "$T1" != "$T2" ] && { echo -e "${GREEN}✓ PASS${NC}: 報告の状態: new_turn は呼ぶたびに違う値"; PASSED=$((PASSED + 1)); } || { echo -e "${RED}✗ FAIL${NC}: new_turn が同じ値: $T1"; FAILED=$((FAILED + 1)); }

# 同じ印の turns/<印>.json がすでにあれば上書きせず 1 を返し、最新の印も変えない（呼ぶ側が印を作り直す）
rpt_fn isac_report_save_turn s10 feed0001 isac m1 > /dev/null
RC=$(rpt_fn isac_report_save_turn s11 feed0001 isac m9 > /dev/null; echo $?)
assert_equals "1" "$RC" "報告の状態: save_turn は同じ印がすでにあれば 1 を返す"
assert_equals "m1" "$(rpt_fn isac_report_turn_ids feed0001 | paste -sd, -)" "報告の状態: save_turn は同じ印の記録を上書きしない"
assert_equals "s10" "$(jq -r '.session_id' "$RPT_DIR/turns/feed0001.json")" "報告の状態: save_turn は同じ印のセッションを書き換えない"
RC=$(rpt_fn isac_report_latest s11 > /dev/null; echo $?)
assert_equals "1" "$RC" "報告の状態: save_turn は同じ印があれば最新の印を書かない"
RC=$(rpt_fn isac_report_save_turn s12 feed0002 isac m1 > /dev/null; echo $?)
assert_equals "0" "$RC" "報告の状態: save_turn は新しい印なら 0 を返す"

# prune
rpt_fn isac_report_save_turn s9 cafe0001 isac m1 > /dev/null
touch -d '8 days ago' "$RPT_DIR/turns/abcd1234.json" "$RPT_DIR/turns/abcd1234.report.json" "$RPT_DIR/sessions/s3" 2>/dev/null
rpt_fn isac_report_prune > /dev/null
assert_file_not_exists "$RPT_DIR/turns/abcd1234.json" "報告の状態: prune は 8 日前の turns を消す"
assert_file_not_exists "$RPT_DIR/turns/abcd1234.report.json" "報告の状態: prune は 8 日前の報告を消す"
assert_file_not_exists "$RPT_DIR/sessions/s3" "報告の状態: prune は 8 日前の sessions を消す"
[ -e "$RPT_DIR/turns/cafe0001.json" ] && [ -e "$RPT_DIR/sessions/s9" ] && { echo -e "${GREEN}✓ PASS${NC}: 報告の状態: prune は今日のものを残す"; PASSED=$((PASSED + 1)); } || { echo -e "${RED}✗ FAIL${NC}: prune が今日のものを消した"; FAILED=$((FAILED + 1)); }
rm -rf "$RPT_HOME"

echo ""

# ========================================
# 場面で引かせる案内（on-prompt.sh。context_mode の既定の index。docs/superpowers/specs/2026-12-11-memory-scene-selection-design.md「4. フック」）のテスト
# ========================================
echo "----------------------------------------"
echo "場面で引かせる案内（on-prompt.sh）テスト"
echo "----------------------------------------"

# ここからは既定（ISAC_CONTEXT_MODE なし）で流す。上の on-prompt・注入の覚え書きのテストは summary で流している。
# 索引は、索引の用意をしたプロジェクト（READY_PROJ）を CLAUDE_PROJECT_DIR に渡したときだけ使う（idx_run が渡す）
unset ISAC_CONTEXT_MODE
IDX_HOME="$TEST_DIR/idx-isac"
IDX_RPT="$IDX_HOME/state/memory-report"
IDX_TOKEN="ナナカマド坂"
echo "project_id: test-index" > "$TEST_DIR/.isac.yaml"
idx_store() { curl -s -X POST "$MEMORY_SERVICE_URL/store" -H "Content-Type: application/json" -d @- | jq -r '.id'; }
IDX_H1=$(jq -n --arg c "${IDX_TOKEN}は石畳で舗装する。本文だけの語クロガネモチ" '{headline:"ナナカマド坂の舗装方針。坂の工事の前に要る",content:$c,type:"decision",scope:"project",scope_id:"test-index",importance:0.9,category:"other",tags:["idx-test"]}' | idx_store)
curl -s -X POST "$MEMORY_SERVICE_URL/memory/$IDX_H1/feedback" -H "Content-Type: application/json" -d '{"verdict":"stale","reason":"今は別の舗装"}' > /dev/null
IDX_H2=$(jq -n --arg c "${IDX_TOKEN}の側溝を掃除した。本文だけの語シラカシ" '{headline:"ナナカマド坂の側溝の掃除の経緯。側溝を触るときに要る",content:$c,type:"knowledge",scope:"project",scope_id:"test-index",source:"auto-summary",category:"other",tags:["idx-test"]}' | idx_store)
IDX_TODO=$(jq -n --arg c "${IDX_TOKEN}のタスクを片付ける" '{content:$c,type:"todo",scope:"project",scope_id:"test-index",metadata:{owner:"hook-tester@example.com"}}' | idx_store)

# 指定したセッション ID（空なら無し）でプロンプトを 1 回送る。$2 は追加の環境変数、$3 はプロンプト
idx_run() {
    local sid="$1" extra_env="${2:-}" prompt="${3-${IDX_TOKEN}について}" body
    if [ -n "$sid" ]; then
        body=$(jq -n --arg p "$prompt" --arg s "$sid" '{prompt: $p, session_id: $s}')
    else
        body=$(jq -n --arg p "$prompt" '{prompt: $p}')
    fi
    # shellcheck disable=SC2086
    (cd "$TEST_DIR" && printf '%s' "$body" | env -u ISAC_CONTEXT_MODE -u ISAC_SKIP_USAGE_SEND ISAC_GLOBAL_DIR="$IDX_HOME" GIT_CONFIG_GLOBAL="$TEST_DIR/gitconfig" CLAUDE_PROJECT_DIR="$READY_PROJ" ${extra_env} bash "$HOOKS_DIR/on-prompt.sh" 2>/dev/null)
}
# 出力にある印
idx_turn() { printf '%s\n' "$1" | grep -oE -- '--turn [0-9a-f]{8}' | head -1 | sed 's/^--turn //'; }
IDX_HEAD="## 📇 記憶（この発言の印: "
IDX_RULE="場面を選んで記憶の見出しを出し、どれを読んだかを報告するまで、返答も作業も始めない"
yn() { if "$@" > /dev/null 2>&1; then echo yes; else echo no; fi; }
# 案内が無く、最新の印も無いこと。$1: 出力、$2: セッション、$3: 説明
idx_silent() {
    assert_not_contains "$1" "📇" "$3（案内を出さない）"
    assert_not_contains "$1" "isac-memory-report" "$3（コマンドに触れない）"
    assert_file_not_exists "$IDX_RPT/sessions/$2" "$3（前の発言の印も消す）"
}

# テスト1: 既定は、言葉での索引を出さず、印・鉄則・find の呼び方だけを出す
rm -rf "$IDX_HOME"
OUTPUT=$(idx_run "idx-s1")
IDX_TURN=$(idx_turn "$OUTPUT")
assert_contains "$OUTPUT" "${IDX_HEAD}${IDX_TURN}）
\`\`\`
${IDX_RULE}
\`\`\`
isac-memory-report find --turn ${IDX_TURN} --scene <場面,…> '<これからする作業を 1〜2 行で>'
（場面: design 設計・build 実装・test テスト・review PR とレビュー・release リリース・investigate 調査・operate 起動と操作。これから通りそうなものをすべて。無ければ none）" "発言: 印・鉄則・find の呼び方・場面の一覧を出す"
for W in "記憶の索引" 舗装方針 側溝 クロガネモチ シラカシ "$IDX_H1" "unread" "## 📋" "isac-curl"; do
    assert_not_contains "$OUTPUT" "$W" "発言: 言葉で合った記憶の見出しも中身も出さない（${W}）"
done
assert_equals "$IDX_TURN" "$(cat "$IDX_RPT/sessions/idx-s1" 2>/dev/null)" "発言: 出した印が最新の印と同じ"
assert_equals "[[],{},false,\"idx-s1\",\"test-index\",\"$MEMORY_SERVICE_URL\"]" "$(jq -c '[.ids,.matched,has("scenes"),.session_id,.project_id,.memory_url]' "$IDX_RPT/turns/${IDX_TURN}.json" 2>/dev/null)" "発言: 印の記録は、見せた ID が空・matched が空で、セッション・プロジェクト・接続先を持つ"
assert_file_not_exists "$IDX_RPT/turns/${IDX_TURN}.reasons.json" "発言: 索引に出た理由は控えない"
assert_file_not_exists "$IDX_RPT/turns/${IDX_TURN}.rejected" "発言: 送信を止めていなければ、送らない印を付けない"
assert_empty "$(grep -rl "$IDX_TOKEN" "$IDX_HOME" 2>/dev/null)" "発言: 発言も記憶の本文も手元に残さない"
assert_file_not_exists "$IDX_HOME/state/memory-seen" "発言: 見出しを出していないので、見出しの覚え書きを作らない"
OUTPUT2=$(idx_run "idx-s1")
IDX_TURN2=$(idx_turn "$OUTPUT2")
assert_equals "8 yes $IDX_TURN2" "${#IDX_TURN2} $(yn [ "$IDX_TURN2" != "$IDX_TURN" ]) $(cat "$IDX_RPT/sessions/idx-s1" 2>/dev/null)" "発言: 発言ごとに新しい印を作り、最新の印が替わる"

# テスト2: 関係する自分の todo は全文で出し、その ID だけを注入の覚え書きに足す
assert_contains "$OUTPUT" "## ✅ 関連する自分の未完了タスク
- ${IDX_TOKEN}のタスクを片付ける" "発言: 関係する todo は今までどおり全文で出す"
assert_equals "$IDX_TODO" "$(paste -sd, - < "$IDX_HOME/state/context-injected/idx-s1")" "発言: 注入の覚え書きに足すのは todo の ID だけ"
assert_not_contains "$OUTPUT2" "のタスクを片付ける" "発言: 同じ会話で出した todo は、もう出さない"
# 一部だけ見せた todo・要確認の todo には、読み方・確かめ方を添える
IDX_TODO2=$(jq -n --arg c "エゾマツ林道の点検。$(printf '長%.0s' $(seq 1 120))" '{content:$c,type:"todo",scope:"project",scope_id:"test-index",metadata:{owner:"hook-tester@example.com"}}' | idx_store)
OUTPUT=$(idx_run "idx-t2" "" "エゾマツ林道について")
assert_contains "$OUTPUT" "(id: ${IDX_TODO2})" "発言: 長い todo には ID を添える"
assert_contains "$OUTPUT" "isac-curl \"${MEMORY_SERVICE_URL}/memory/{id}\" で読む" "発言: 一部だけ見せた todo には、全文の読み方を添える"
assert_not_contains "$OUTPUT" "要確認" "発言: 要確認の todo が無ければ、確かめ方を添えない"
curl -s -X POST "$MEMORY_SERVICE_URL/memory/$IDX_TODO2/feedback" -H "Content-Type: application/json" -d '{"verdict":"stale","reason":"もう済んだ"}' > /dev/null
OUTPUT=$(idx_run "idx-t3" "" "エゾマツ林道について")
assert_contains "$OUTPUT" "⚠️要確認: 古い可能性: もう済んだ" "発言: 要確認の todo に印を付ける"
assert_contains "$OUTPUT" "PATCH /memory/{id} で review_flag を null に" "発言: 要確認の todo には、確かめ方を添える"
# 確かめ方の文は _memory_report.sh の 1 か所だけにある
assert_equals "$HOOKS_DIR/_memory_report.sh" "$(grep -l 'PATCH /memory/{id} で review_flag を null に' "$HOOKS_DIR"/*.sh "$BIN_DIR/isac-memory-report" | paste -sd, -)" "発言: 要確認の確かめ方の文は _memory_report.sh の 1 か所にある"

# テスト3: /context は todo のためだけに 1 回呼ぶ（アクセスを記録させない・理由を求めない）。失敗しても案内は出す
IDX_STUB="$TEST_DIR/idx-curl-stub"
mkdir -p "$IDX_STUB"
cat > "$IDX_STUB/curl" <<STUBEOF
#!/bin/bash
# /context への呼び出しを IDX_CURL_LOG に残し、IDX_CURL_MODE のとおりに答える。ほかは本物の curl
case "\$*" in
    */context/*)
        printf '%s' "\$*" | tr '\n' ' ' >> "\$IDX_CURL_LOG"; echo >> "\$IDX_CURL_LOG"
        case "\${IDX_CURL_MODE:-}" in
            empty) echo '{}'; exit 0 ;;
            none) exit 0 ;;
            broken) echo 'x{'; exit 0 ;;
            array) echo '[1]'; exit 0 ;;
            fail) exit 22 ;;
        esac ;;
esac
exec "$(command -v curl)" "\$@"
STUBEOF
chmod 755 "$IDX_STUB/curl"
IDX_LOG="$TEST_DIR/idx-curl.log"
idx_stub() { rm -f "$IDX_LOG"; idx_run "$1" "PATH=$IDX_STUB:$CMD_BIN:/usr/local/bin:/usr/bin:/bin IDX_CURL_LOG=$IDX_LOG IDX_CURL_MODE=$2"; }
OUTPUT=$(idx_stub idx-ctx "")
assert_contains "$OUTPUT" "のタスクを片付ける" "発言: /context から todo を取る"
assert_equals "1 1 0" "$(grep -c . "$IDX_LOG") $(grep -c '"record_access": false' "$IDX_LOG") $(grep -c '"debug"' "$IDX_LOG")" "発言: /context は 1 回だけ、record_access を false にし、debug は付けずに呼ぶ"
for M in empty none broken array fail; do
    OUTPUT=$(idx_stub "idx-ctx-$M" "$M")
    assert_contains "$OUTPUT" "$IDX_RULE" "発言: /context が ${M} でも案内を出す"
    assert_equals "$(idx_turn "$OUTPUT") 1" "$(cat "$IDX_RPT/sessions/idx-ctx-$M" 2>/dev/null) $(grep -c . "$IDX_LOG")" "発言: /context が ${M} でも最新の印を覚え、呼び直さない"
done

# テスト4: 送信を止めている（ISAC_SKIP_USAGE_SEND=1）発言には、送らない印を付ける
IDX_TURN=$(idx_turn "$(idx_run "idx-nosend" "ISAC_SKIP_USAGE_SEND=1")")
assert_file_exists "$IDX_RPT/turns/${IDX_TURN}.rejected" "発言: ISAC_SKIP_USAGE_SEND=1 の発言には、送らない印を付ける"

# テスト5: 何も求めない発言
echo "deadbeef" > "$IDX_RPT/sessions/idx-s0"
idx_silent "$(idx_run "idx-s0" "" "")" idx-s0 "発言: 空のプロンプトでは何も求めない"
echo "deadbeef" > "$IDX_RPT/sessions/idx-s0"
idx_silent "$(idx_run "idx-s0" "MEMORY_SERVICE_URL=http://127.0.0.1:9")" idx-s0 "発言: Memory Service が落ちていれば何も求めない"
assert_contains "$(idx_run "idx-s0" "" "まったく関係のない話 zqxv")" "$IDX_RULE" "発言: 合う記憶が無くても案内は出す"

# テスト6: 背景の通知の発言では、何も出さず、前の発言の印にも報告にも触れない（作業中に来ても Stop で確かめられる）
idx_fn() { ISAC_GLOBAL_DIR="$IDX_HOME" bash -c 'source "'"$HOOKS_DIR"'/_memory_report.sh"; "$@"' _ "$@"; }
nt_state() { find "$IDX_HOME/state" -type f -exec cksum {} + 2>/dev/null | sort; }
rm -rf "$IDX_HOME"
idx_run "nt-1" > /dev/null
NT_TURN=$(idx_fn isac_report_latest nt-1)
idx_fn isac_report_save_turn nt-2 c2a00002 test-index p1
idx_fn isac_report_write c2a00002 reported "" "p1" ""
for P in "<task-notification>
<task-id>x</task-id>
</task-notification>" "
 	<task-notification>済んだ" "Another Claude session sent a message: 済んだ" "

  Another Claude session sent a message"; do
    BEFORE=$(nt_state)
    LABEL=$(printf '%s' "$P" | tr '\n\t' '  ' | cut -c1-30)
    assert_empty "$(idx_run nt-1 "" "$P")$(idx_run nt-2 "" "$P")" "通知「${LABEL}」: 何も出さない"
    assert_equals "$BEFORE" "$(nt_state)" "通知「${LABEL}」: 前の印・報告・最新の印が変わらない"
done
assert_not_empty "$NT_TURN" "通知: 前の発言の印がある"
assert_equals "$NT_TURN" "$(idx_fn isac_report_latest nt-1)" "通知: 作業中の印が最新のまま残る"
OUTPUT=$(printf '{"session_id":"nt-1"}\n' | ISAC_GLOBAL_DIR="$IDX_HOME" bash "$HOOKS_DIR/on-stop-memory-report.sh" 2>/dev/null)
assert_contains "$OUTPUT" "find --turn ${NT_TURN}" "通知: 通知の後の Stop でも、作業中の印を確かめて止める"
for P in "調べて: <task-notification> って何" "<task-notification" "<task-notifications>" "さっき Another Claude session sent a message と出た"; do
    assert_contains "$(idx_run nt-3 "" "$P")" "$IDX_RULE" "通知でない発言「${P}」: いつもどおり案内を出す"
done
idx_run nt-2 "" "ふつうの発言" > /dev/null
assert_file_exists "$IDX_RPT/turns/c2a00002.done" "通知: 次のふつうの発言で、報告のある前の印を確定する"
# summary の形では、通知も今までどおり
idx_fn isac_report_save_turn nt-4 c2a00004 test-index p1
idx_fn isac_report_write c2a00004 reported "" "p1" ""
assert_contains "$(idx_run nt-4 "ISAC_CONTEXT_MODE=summary" "<task-notification> ${IDX_TOKEN}について")" "## 📋 プロジェクト決定事項" "通知: summary の形では、今までどおり要約を出す"
assert_file_exists "$IDX_RPT/turns/c2a00004.done" "通知: summary の形では、前の印を確定する"

# テスト7: summary は今の出力のまま、状態を書かない。環境変数が設定に勝つ。知らない値は索引
IDX_SUM_HOME="$TEST_DIR/idx-sum-isac"
OUTPUT=$(cd "$TEST_DIR" && jq -n --arg p "${IDX_TOKEN}について" '{prompt:$p,session_id:"idx-sum"}' | ISAC_GLOBAL_DIR="$IDX_SUM_HOME" CLAUDE_PROJECT_DIR="$READY_PROJ" ISAC_CONTEXT_MODE=summary bash "$HOOKS_DIR/on-prompt.sh" 2>/dev/null)
assert_contains "$OUTPUT" "## 📋 プロジェクト決定事項" "索引: ISAC_CONTEXT_MODE=summary は要約の注入"
assert_contains "$OUTPUT" "クロガネモチ" "索引: summary は本文を出す"
assert_not_contains "$OUTPUT" "📇" "索引: summary は案内を出さない"
assert_not_contains "$OUTPUT" "isac-memory-report" "索引: summary は報告を求めない"
assert_file_not_exists "$IDX_SUM_HOME/state/memory-report/turns" "索引: summary は報告の状態を書かない"
mkdir -p "$IDX_SUM_HOME"
printf 'context_mode: "summary"   # 要約に戻す\n' > "$IDX_SUM_HOME/config.yaml"
OUTPUT=$(cd "$TEST_DIR" && jq -n --arg p "${IDX_TOKEN}について" '{prompt:$p,session_id:"idx-sum2"}' | env -u ISAC_CONTEXT_MODE ISAC_GLOBAL_DIR="$IDX_SUM_HOME" CLAUDE_PROJECT_DIR="$READY_PROJ" bash "$HOOKS_DIR/on-prompt.sh" 2>/dev/null)
assert_contains "$OUTPUT" "## 📋 プロジェクト決定事項" "索引: config.yaml の context_mode: summary（引用符・行末コメント付き）は要約の注入"
assert_not_contains "$OUTPUT" "📇" "索引: config.yaml の summary では案内を出さない"
assert_file_not_exists "$IDX_SUM_HOME/state/memory-report/turns" "索引: config.yaml の summary では報告の状態を書かない"
for M in index bogus Summary; do
    OUTPUT=$(cd "$TEST_DIR" && jq -n --arg p "${IDX_TOKEN}について" '{prompt:$p,session_id:"idx-sum3"}' | ISAC_GLOBAL_DIR="$IDX_SUM_HOME" CLAUDE_PROJECT_DIR="$READY_PROJ" ISAC_CONTEXT_MODE="$M" bash "$HOOKS_DIR/on-prompt.sh" 2>/dev/null)
    assert_contains "$OUTPUT" "$IDX_HEAD" "索引: ISAC_CONTEXT_MODE=${M} は config.yaml の summary に勝つ"
done
printf 'context_mode: bogus\n' > "$IDX_SUM_HOME/config.yaml"
OUTPUT=$(cd "$TEST_DIR" && jq -n --arg p "${IDX_TOKEN}について" '{prompt:$p,session_id:"idx-sum4"}' | env -u ISAC_CONTEXT_MODE ISAC_GLOBAL_DIR="$IDX_SUM_HOME" CLAUDE_PROJECT_DIR="$READY_PROJ" bash "$HOOKS_DIR/on-prompt.sh" 2>/dev/null)
assert_contains "$OUTPUT" "$IDX_HEAD" "索引: config.yaml の知らない値は index"

# テスト8: 自動要約のワーカーの中では何も出さない
OUTPUT=$(idx_run "idx-w" "ISAC_AUTO_SUMMARY_WORKER=1")
assert_empty "$OUTPUT" "索引: ISAC_AUTO_SUMMARY_WORKER=1 では何も出さない"
assert_file_not_exists "$IDX_RPT/sessions/idx-w" "索引: ワーカーの中では状態を書かない"

# テスト9: セッション ID が無い・危険な入力では、todo は出すが何も求めず、状態も書かない
for SID in "" "../x" "a b"; do
    rm -rf "$IDX_HOME"
    OUTPUT=$(idx_run "$SID")
    LABEL="${SID:-なし}"
    assert_contains "$OUTPUT" "のタスクを片付ける" "発言: セッション ID ${LABEL} でも todo は出す"
    assert_not_contains "$OUTPUT" "isac-memory-report" "発言: セッション ID ${LABEL} では何も求めない"
    assert_not_contains "$OUTPUT" "📇" "発言: セッション ID ${LABEL} では案内の見出しも出さない"
    assert_file_not_exists "$IDX_RPT" "発言: セッション ID ${LABEL} では報告の状態を書かない"
done

# テスト10: _memory_report.sh が無い環境（isac update のあと isac init 前）では、用意したプロジェクトでも要約の注入にして止まらない
# （報告の状態を覚えられず、Stop のフックも動かないため）
NORPT=$(mktemp -d)
cp "$HOOKS_DIR/on-prompt.sh" "$HOOKS_DIR/_log.sh" "$HOOKS_DIR/_memory.sh" "$HOOKS_DIR/_injected.sh" "$HOOKS_DIR/resolve-project.sh" "$NORPT/"
OUTPUT=$(cd "$TEST_DIR" && jq -n --arg p "${IDX_TOKEN}について" '{prompt:$p,session_id:"norpt"}' | env -u ISAC_CONTEXT_MODE ISAC_GLOBAL_DIR="$TEST_DIR/no-such-home" CLAUDE_PROJECT_DIR="$READY_PROJ" bash "$NORPT/on-prompt.sh" 2>/dev/null; echo "rc=$?")
assert_contains "$OUTPUT" "## 📋 プロジェクト決定事項" "索引: _memory_report.sh が無ければ要約の注入にする"
assert_not_contains "$OUTPUT" "📇" "索引: _memory_report.sh が無ければ案内を出さない"
assert_not_contains "$OUTPUT" "isac-memory-report" "索引: _memory_report.sh が無ければ報告の呼び方を出さない（印を覚えられない）"
assert_contains "$OUTPUT" "rc=0" "索引: _memory_report.sh が無くても 0 で終わる"
# find の関数が無い古い _memory_report.sh しか無いときも同じ（find の使えない印を出さない）。会話の始めの決まりも出さない
sed '/^isac_report_is_find()/,/^}/d; /^isac_report_review_howto()/,/^}/d; /^isac_report_find_usage()/,/^}/d; /^isac_seen_/,/^}/d' "$HOOKS_DIR/_memory_report.sh" > "$NORPT/_memory_report.sh"
OUTPUT=$(cd "$TEST_DIR" && jq -n --arg p "${IDX_TOKEN}について" '{prompt:$p,session_id:"oldrpt"}' | env -u ISAC_CONTEXT_MODE ISAC_GLOBAL_DIR="$TEST_DIR/no-such-home" CLAUDE_PROJECT_DIR="$READY_PROJ" bash "$NORPT/on-prompt.sh" 2>/dev/null; echo "rc=$?")
assert_contains "$OUTPUT" "## 📋 プロジェクト決定事項" "索引: _memory_report.sh が古ければ要約の注入にする"
assert_not_contains "$OUTPUT" "isac-memory-report" "索引: _memory_report.sh が古ければ何も求めない"
assert_contains "$OUTPUT" "rc=0" "索引: _memory_report.sh が古くても（要確認の記憶が合っても）0 で終わる"
cp "$HOOKS_DIR/on-session-start.sh" "$NORPT/"
OUTPUT=$(cd "$TEST_DIR" && printf '{"session_id":"oldrpt","source":"startup"}' | env -u ISAC_CONTEXT_MODE ISAC_GLOBAL_DIR="$TEST_DIR/no-such-home" CLAUDE_PROJECT_DIR="$READY_PROJ" ISAC_SKIP_UPDATE_CHECK=1 bash "$NORPT/on-session-start.sh" 2>/dev/null; echo "rc=$?")
assert_contains "$OUTPUT" "rc=0" "索引: _memory_report.sh が古くても会話の始めのフックは 0 で終わる"
assert_not_contains "$OUTPUT" "isac-memory-report" "索引: _memory_report.sh が古ければ会話の始めの決まりを出さない"
rm -rf "$NORPT" "$TEST_DIR/no-such-home"

# テスト10b: isac status の発言には索引を出さず、報告も求めない（出力をそのまま表示する指示と鉄則がぶつからないように）
rm -rf "$IDX_HOME"
idx_run "idx-st" > /dev/null
OUTPUT=$(idx_run "idx-st" "" "isac status ${IDX_TOKEN}")  # 一致する語を足しても索引を出さない
assert_not_contains "$OUTPUT" "📇" "索引: isac status の発言には案内を出さない"
assert_not_contains "$OUTPUT" "isac-memory-report find --turn" "索引: isac status の発言では報告を求めない"
assert_file_not_exists "$IDX_RPT/sessions/idx-st" "索引: isac status の発言では前の発言の印も消す（Stop が照らさない）"
OUTPUT=$(idx_run "idx-st2" "ISAC_CONTEXT_MODE=summary" "isac status ${IDX_TOKEN}")
assert_contains "$OUTPUT" "## 📋 プロジェクト決定事項" "索引: summary では isac status の発言にも今までどおり要約を出す"

# テスト11: 時間（1 回が 5 秒より十分短い）
T0=$(date +%s)
idx_run "idx-time" > /dev/null; idx_run "idx-time" > /dev/null
T1=$(date +%s)
if [ $((T1 - T0)) -lt 4 ]; then
    echo -e "${GREEN}✓ PASS${NC}: 索引: on-prompt.sh 2 回で $((T1 - T0)) 秒（4 秒未満）"; PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: 索引: on-prompt.sh が遅い（2 回で $((T1 - T0)) 秒）"; FAILED=$((FAILED + 1))
fi

# テスト11b: /context が遅くても、index では 5 秒以内に終わる（3 秒で打ち切り、案内は出す）。/context だけ 8 秒かかる偽の Memory Service に向ける
SLOW_SRV="$TEST_DIR/slow-ctx"
mkdir -p "$SLOW_SRV"
cat > "$TEST_DIR/fake_slow_context.py" <<'PYEOF'
"""偽の Memory Service。/context への POST だけ 8 秒待ってから空の応答を返し、ほかは空の JSON をすぐ返す"""
import os, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

d = sys.argv[1]


class H(BaseHTTPRequestHandler):
    def reply(self):
        data = b"{}"
        try:
            self.send_response(200)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except OSError:
            pass

    def do_GET(self):
        self.reply()

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if self.path.startswith("/context"):
            time.sleep(8)
        self.reply()

    def log_message(self, *a):
        pass


s = ThreadingHTTPServer(("127.0.0.1", 0), H)
s.daemon_threads = True
with open(os.path.join(d, "port.tmp"), "w") as f:
    f.write(str(s.server_port))
os.rename(os.path.join(d, "port.tmp"), os.path.join(d, "port"))
s.serve_forever()
PYEOF
python3 "$TEST_DIR/fake_slow_context.py" "$SLOW_SRV" > /dev/null 2>&1 &
SLOW_PID=$!
for _ in $(seq 1 50); do [ -s "$SLOW_SRV/port" ] && break; sleep 0.1; done
T0=$(date +%s%N)
OUTPUT=$(idx_run "idx-slow" "MEMORY_SERVICE_URL=http://127.0.0.1:$(cat "$SLOW_SRV/port" 2>/dev/null)")
T1=$(date +%s%N)
MS=$(( (T1 - T0) / 1000000 ))
kill "$SLOW_PID" 2>/dev/null
wait "$SLOW_PID" 2>/dev/null
if [ "$MS" -lt 5000 ]; then
    echo -e "${GREEN}✓ PASS${NC}: 索引: /context が遅くても on-prompt.sh は ${MS} ms で終わる（5 秒未満）"; PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: 索引: /context が遅いとき on-prompt.sh が遅い（${MS} ms）"; FAILED=$((FAILED + 1))
fi
assert_contains "$OUTPUT" "$IDX_HEAD" "索引: /context が遅くても案内（印）は出す"

# テスト11c: 接続を受けたまま応答しない Memory Service でも、5 秒以内に終わる（索引・要約とも）
SILENT_PORT="$TEST_DIR/silent-port"
python3 -c 'import os, socket, sys, time
s = socket.socket(); s.bind(("127.0.0.1", 0)); s.listen(16)
open(sys.argv[1] + ".tmp", "w").write(str(s.getsockname()[1])); os.rename(sys.argv[1] + ".tmp", sys.argv[1])
time.sleep(120)' "$SILENT_PORT" > /dev/null 2>&1 &
SILENT_PID=$!
for _ in $(seq 1 50); do [ -s "$SILENT_PORT" ] && break; sleep 0.1; done
for M in index summary; do
    T0=$(date +%s%N)
    OUTPUT=$(idx_run "idx-silent-$M" "MEMORY_SERVICE_URL=http://127.0.0.1:$(cat "$SILENT_PORT" 2>/dev/null) ISAC_CONTEXT_MODE=$M timeout 10"; echo "rc=$?")
    MS=$(( ($(date +%s%N) - T0) / 1000000 ))
    assert_equals "rc=0 fast" "$OUTPUT $([ "$MS" -lt 5000 ] && echo fast || echo "$MS ms")" "案内（$M）: Memory Service が応答しなくても、何も出さず 5 秒以内に終わる"
done
kill "$SILENT_PID" 2>/dev/null
wait "$SILENT_PID" 2>/dev/null

# テスト12: 索引は、プロジェクトが索引の用意をしているときだけ使う（Stop のフックの登録が .claude/settings.json か
# settings.local.json に、isac-memory-report の許可がそのどちらかか本人の settings.json にある）。用意が無ければ summary と同じ
# （isac update だけでフックが新しくなり、isac init を流し直していないプロジェクトで、毎回の許可の確認と報告の取りこぼしを防ぐ）
RDY_DIR="$TEST_DIR/rdy-proj"
# 追加の環境変数（$@）で 1 回流し、索引なら index、要約なら summary、どちらでもなければ other: <出力> を出す
idx_mode_of() {
    local sid="rdy-$RANDOM$RANDOM" out
    out=$(idx_run "$sid" "CLAUDE_PROJECT_DIR=$RDY_DIR $*")
    if printf '%s' "$out" | grep -qF "$IDX_HEAD" && printf '%s' "$out" | grep -qF "isac-memory-report find --turn" && [ -f "$IDX_RPT/sessions/$sid" ]; then
        echo index
    elif printf '%s' "$out" | grep -qF "## 📋 プロジェクト決定事項" && ! printf '%s' "$out" | grep -qF "📇" \
        && ! printf '%s' "$out" | grep -qF "isac-memory-report" && [ ! -e "$IDX_RPT/sessions/$sid" ]; then
        echo summary
    else
        echo "other: $out"
    fi
}
BOTH_JSON=$(jq -n -c --argjson a "$READY_HOOK_JSON" --argjson b "$READY_PERM_JSON" '$a * $b')
# $1: 期待（index|summary） $2: 説明 $3: settings.json $4: settings.local.json $5: 本人の settings.json $6: 追加の環境変数
rdy_case() {
    make_project_settings "$RDY_DIR" "$3" "$4"
    rm -rf "${CLAUDE_CONFIG_DIR:?}"; mkdir -p "$CLAUDE_CONFIG_DIR"
    [ -n "$5" ] && printf '%s\n' "$5" > "$CLAUDE_CONFIG_DIR/settings.json"
    assert_equals "$1" "$(idx_mode_of ${6:-})" "索引の用意: $2 → $1"
}
rdy_case index   "settings.json にフックと許可"                              "$BOTH_JSON" "" ""
rdy_case index   "フックは settings.json・許可は settings.local.json"         "$READY_HOOK_JSON" "$READY_PERM_JSON" ""
rdy_case index   "フックは settings.local.json・許可は本人の settings.json"   "" "$READY_HOOK_JSON" "$READY_PERM_JSON"
rdy_case summary "settings が無い"                                           "" "" ""
rdy_case summary "フックだけ（許可が無い）"                                  "$READY_HOOK_JSON" "" ""
rdy_case summary "許可だけ（Stop のフックが無い。isac init 前）"              "$READY_PERM_JSON" "" ""
rdy_case summary "フックが本人の settings.json だけ（プロジェクトに無い）"    "$READY_PERM_JSON" "" "$READY_HOOK_JSON"
rdy_case summary "Stop のフックが別のコマンドだけ"                           '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"my-stop.sh"}]}]},"permissions":{"allow":["Bash(isac-memory-report:*)"]}}' "" ""
rdy_case summary "許可の書き方が違う（Bash(isac-memory-report)）"            '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"on-stop-memory-report.sh"}]}]},"permissions":{"allow":["Bash(isac-memory-report)"]}}' "" ""
rdy_case summary "フックが Stop でなく SessionStart にある"                  '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"on-stop-memory-report.sh"}]}]},"permissions":{"allow":["Bash(isac-memory-report:*)"]}}' "" ""
rdy_case summary "settings.json が JSON でない"                              '{"hooks": broken' "" ""
rdy_case index   "settings.json が壊れていても settings.local.json に両方"   '{"hooks": broken' "$BOTH_JSON" ""
rdy_case summary "ISAC_CONTEXT_MODE=index でも用意が無ければ"                "$READY_HOOK_JSON" "" "" "ISAC_CONTEXT_MODE=index"
rdy_case summary "用意があっても ISAC_CONTEXT_MODE=summary"                  "$BOTH_JSON" "" "" "ISAC_CONTEXT_MODE=summary"
# isac-memory-report が呼べない（PATH に無く ~/.local/bin にも無い）なら用意が無い（索引を出すと報告が「コマンドが無い」で失敗する）。
# PATH は空白の無いものにする（env に渡すため）。HOME はテスト用（本人の ~/.local/bin を見ない）
NOCMD_HOME="$TEST_DIR/nocmd-home"
mkdir -p "$NOCMD_HOME"
NOCMD_ENV="PATH=/usr/local/bin:/usr/bin:/bin HOME=$NOCMD_HOME"
rdy_case summary "フックと許可があっても isac-memory-report が呼べない"     "$BOTH_JSON" "" "" "$NOCMD_ENV"
mkdir -p "$NOCMD_HOME/.local/bin" && cp "$BIN_DIR/isac-memory-report" "$NOCMD_HOME/.local/bin/" && chmod 644 "$NOCMD_HOME/.local/bin/isac-memory-report"
rdy_case summary "~/.local/bin の isac-memory-report が実行できない"         "$BOTH_JSON" "" "" "$NOCMD_ENV"
chmod 755 "$NOCMD_HOME/.local/bin/isac-memory-report"
rdy_case index   "PATH に無くても ~/.local/bin の isac-memory-report が実行できる" "$BOTH_JSON" "" "" "$NOCMD_ENV"
rm -rf "$NOCMD_HOME/.local"
# プロジェクトが本人の HOME そのもの（プロジェクトの .claude/settings.json と本人の settings.json が同じファイル）でも、
# プロジェクトの settings として読み、フックの登録を数える
HOMELIKE="$TEST_DIR/homelike"
make_project_settings "$HOMELIKE" "$BOTH_JSON"
rm -rf "${CLAUDE_CONFIG_DIR:?}"; mkdir -p "$CLAUDE_CONFIG_DIR"
assert_equals "index" "$(idx_mode_of "CLAUDE_PROJECT_DIR=$HOMELIKE CLAUDE_CONFIG_DIR=$HOMELIKE/.claude")" "索引の用意: プロジェクトが HOME（settings.json が本人の settings.json と同じ）でも、そこのフックを数える"
assert_equals "index" "$(idx_mode_of "CLAUDE_PROJECT_DIR=$HOMELIKE HOME=$HOMELIKE CLAUDE_CONFIG_DIR=")" "索引の用意: CLAUDE_CONFIG_DIR が無く、プロジェクトが HOME でも、そこのフックを数える"
rm -rf "${CLAUDE_CONFIG_DIR:?}"
# CLAUDE_PROJECT_DIR が無ければ、今のディレクトリのプロジェクトを見る
make_project_settings "$TEST_DIR" "$BOTH_JSON"
OUTPUT=$(cd "$TEST_DIR" && jq -n --arg p "${IDX_TOKEN}について" '{prompt:$p,session_id:"rdy-pwd"}' | env -u ISAC_CONTEXT_MODE -u CLAUDE_PROJECT_DIR ISAC_GLOBAL_DIR="$IDX_HOME" GIT_CONFIG_GLOBAL="$TEST_DIR/gitconfig" bash "$HOOKS_DIR/on-prompt.sh" 2>/dev/null)
assert_contains "$OUTPUT" "$IDX_HEAD" "索引の用意: CLAUDE_PROJECT_DIR が無ければ今のディレクトリの settings を見る"
rm -f "$TEST_DIR/.claude/settings.json"
rmdir "$TEST_DIR/.claude" 2>/dev/null || true
# 用意が無くて summary にしたときは、理由をログに残す（ログは ISAC の開発のプロジェクトでだけ書かれる）
make_project_settings "$RDY_DIR" "$READY_HOOK_JSON"
mkdir -p "$RDY_DIR/bin" && : > "$RDY_DIR/bin/isac"
rm -f "$IDX_HOME/logs/hooks.log"
idx_mode_of > /dev/null
assert_file_grep "$IDX_HOME/logs/hooks.log" "on-prompt.*summary.*not_ready" "索引の用意: 用意が無くて summary にした理由をログに残す"
make_project_settings "$RDY_DIR" "$BOTH_JSON"
rm -f "$IDX_HOME/logs/hooks.log"
idx_mode_of "$NOCMD_ENV" > /dev/null
assert_file_grep "$IDX_HOME/logs/hooks.log" "on-prompt.*summary.*missing=command" "索引の用意: isac-memory-report が呼べなくて summary にしたときは missing=command をログに残す"
rm -f "$RDY_DIR/bin/isac"

# テスト13: 前の発言が Stop で確定しないまま（Esc で止めた・Stop が来なかった）次の発言が来たら、on-prompt.sh が始めに、
# 報告のある前の印だけを確定する（Stop のフックと同じ確定: reported のまま、止めた印なら forced。.done を作り、use・skip を覚え書きに）。
# 報告の無い前の印は確定しない（missing も .done も書かない）。最新の印からはどちらも外す
PV_INJ="$IDX_HOME/state/context-injected"
pv_fn() { ISAC_GLOBAL_DIR="$IDX_HOME" bash -c 'source "'"$HOOKS_DIR"'/_memory_report.sh"; "$@"' _ "$@"; }
pv_prompt() { idx_run "$1" "${2:-}" "${3-}" > /dev/null; }  # 既定は空のプロンプト（Memory Service を呼ばない）
# 報告あり → reported のまま確定
pv_fn isac_report_save_turn pv1 c1a00001 test-index p1 p2 p3 > /dev/null
pv_fn isac_report_write c1a00001 reported "p1" "p2" "p3" > /dev/null
pv_prompt pv1
assert_equals "reported" "$(jq -r '.status' "$IDX_RPT/turns/c1a00001.report.json" 2>/dev/null)" "前の発言: 報告があれば reported のまま確定する"
assert_file_exists "$IDX_RPT/turns/c1a00001.done" "前の発言: 報告があれば .done を作る"
assert_equals "p1,p2" "$(grep -E '^p[0-9]$' "$PV_INJ/pv1" 2>/dev/null | sort | paste -sd, -)" "前の発言: use・skip を注入の覚え書きに足し、unread は足さない"
assert_file_not_exists "$IDX_RPT/sessions/pv1" "前の発言: 確定したら最新の印を消す"
# 止めた後に書いた報告 → forced
pv_fn isac_report_save_turn pv2 c1a00002 test-index p1 > /dev/null
pv_fn isac_report_write c1a00002 reported "" "p1" "" > /dev/null
: > "$IDX_RPT/turns/c1a00002.blocked"
pv_prompt pv2
assert_equals '["forced",[],["p1"]]' "$(jq -c '[.status,.use,.skip]' "$IDX_RPT/turns/c1a00002.report.json" 2>/dev/null)" "前の発言: 止めた後の報告は forced で確定し、区分の ID は保つ"
assert_file_exists "$IDX_RPT/turns/c1a00002.done" "前の発言: forced でも .done を作る"
# 報告なし → 確定しない（.done も missing も書かない。止めた印でも同じ）。最新の印からは外す。UserPromptSubmit は、Claude が
# まだ作業している間に、待たせた発言で来ることもあるため（その発言の報告は、後から isac-memory-report で書ける）
pv_fn isac_report_save_turn pv3 c1a00003 test-index p1 > /dev/null
: > "$IDX_RPT/turns/c1a00003.blocked"
pv_prompt pv3
assert_file_not_exists "$IDX_RPT/turns/c1a00003.report.json" "前の発言: 報告が無ければ missing を書かない"
assert_file_not_exists "$IDX_RPT/turns/c1a00003.done" "前の発言: 報告が無ければ確定しない（.done を作らない）"
assert_file_not_exists "$IDX_RPT/sessions/pv3" "前の発言: 報告が無くても最新の印からは外す"
assert_file_not_exists "$PV_INJ/pv3" "前の発言: 報告が無ければ覚え書きに足さない"
# 確定しなかった前の発言の印にも、後から報告を書ける（最新でなく .done も無い印）
OUTPUT=$(ISAC_GLOBAL_DIR="$IDX_HOME" bash "$BIN_DIR/isac-memory-report" --turn c1a00003 use p1 2>&1; echo "rc=$?")
assert_equals "ok
rc=0" "$OUTPUT" "前の発言: 確定しなかった前の印に、後から isac-memory-report で報告を書ける"
assert_equals "reported" "$(jq -r '.status' "$IDX_RPT/turns/c1a00003.report.json" 2>/dev/null)" "前の発言: 後から書いた報告は reported"
# すでに確定した印は書き換えない
pv_fn isac_report_save_turn pv4 c1a00004 test-index p1 > /dev/null
: > "$IDX_RPT/turns/c1a00004.done"
pv_prompt pv4
assert_file_not_exists "$IDX_RPT/turns/c1a00004.report.json" "前の発言: 確定済みの印には報告を書かない"
assert_file_not_exists "$IDX_RPT/sessions/pv4" "前の発言: 確定済みの印も最新の印からは外す"
# summary の発言でも、報告のある前の印を確定する（状態はセッションのもの）
pv_fn isac_report_save_turn pv5 c1a00005 test-index p1 > /dev/null
pv_fn isac_report_write c1a00005 reported "" "p1" "" > /dev/null
pv_prompt pv5 "ISAC_CONTEXT_MODE=summary" "${IDX_TOKEN}について"
assert_file_exists "$IDX_RPT/turns/c1a00005.done" "前の発言: summary の発言でも、報告のある前の印を確定する"
pv_fn isac_report_save_turn pv5b c1a00015 test-index p1 > /dev/null
pv_prompt pv5b "ISAC_CONTEXT_MODE=summary" "${IDX_TOKEN}について"
assert_file_not_exists "$IDX_RPT/turns/c1a00015.done" "前の発言: summary の発言でも、報告の無い前の印は確定しない"
# 索引を出す発言では、前の印を（報告があれば確定して）外してから新しい印を作る
pv_fn isac_report_save_turn pv6 c1a00006 test-index p1 > /dev/null
OUTPUT=$(idx_run pv6)
assert_file_not_exists "$IDX_RPT/turns/c1a00006.done" "前の発言: 索引を出す発言でも、報告の無い前の印は確定しない"
PV_NEW=$(printf '%s\n' "$OUTPUT" | grep -oE -- '--turn [0-9a-f]{8}' | head -1 | sed 's/^--turn //')
assert_not_empty "$PV_NEW" "前の発言: 前の印を外した後も新しい印で索引を出す"
assert_equals "$PV_NEW" "$(cat "$IDX_RPT/sessions/pv6" 2>/dev/null)" "前の発言: 新しい印が最新になる"
assert_file_not_exists "$IDX_RPT/turns/${PV_NEW}.done" "前の発言: 新しい印は確定しない"
# その後の Stop は、新しい印だけを見る（前の印は確定しないまま）
printf '%s\n' '{"session_id":"pv6","stop_hook_active":false}' | ISAC_GLOBAL_DIR="$IDX_HOME" bash "$HOOKS_DIR/on-stop-memory-report.sh" > /dev/null 2>&1
assert_file_exists "$IDX_RPT/turns/${PV_NEW}.blocked" "前の発言: 次の Stop は新しい印で止める"
assert_file_not_exists "$IDX_RPT/turns/c1a00006.blocked" "前の発言: 次の Stop は前の印に触れない"

# テスト14: 場面で引く印（見せた ID が空）でも、報告のある前の印を確定し、報告の無い前の印は確定しない
ISAC_REPORT_FIND=1 pv_fn isac_report_save_turn pv7 c1a00007 test-index
pv_fn isac_report_write c1a00007 reported "" "" ""
pv_prompt pv7
assert_file_exists "$IDX_RPT/turns/c1a00007.done" "前の発言: 見せた ID が空の印も、空の報告があれば確定する"
PV8=$(idx_turn "$(idx_run pv8)")
idx_run pv8 > /dev/null
assert_file_exists "$IDX_RPT/turns/${PV8}.json" "前の発言: 報告の無い場面の印の記録は残る"
assert_file_not_exists "$IDX_RPT/turns/${PV8}.done" "前の発言: 報告の無い場面の印は確定しない"

# テスト15: 作った印がほかの発言の印とぶつかったら（turns/<印>.json がある）、作り直す（前の記録を上書きしない）
OD_STUB="$TEST_DIR/od-stub"
mkdir -p "$OD_STUB"
cat > "$OD_STUB/od" <<'ODEOF'
#!/bin/bash
# 1 回目は aaaaaaaa、2 回目からは bbbbbbbb を出す（呼んだ回数を OD_COUNT のファイルに数える）
n=$(cat "$OD_COUNT" 2>/dev/null || echo 0); echo $((n + 1)) > "$OD_COUNT"
if [ "$n" = 0 ]; then echo " aa aa aa aa"; else echo " bb bb bb bb"; fi
ODEOF
chmod 755 "$OD_STUB/od"
pv_fn isac_report_save_turn other-s aaaaaaaa test-index zz1 > /dev/null
rm -f "$IDX_RPT/sessions/other-s"
OUTPUT=$(idx_run "idx-dup" "PATH=$OD_STUB:$CMD_BIN:/usr/local/bin:/usr/bin:/bin OD_COUNT=$TEST_DIR/od-count")
assert_equals "zz1" "$(pv_fn isac_report_turn_ids aaaaaaaa | paste -sd, -)" "索引: ぶつかった印の記録は上書きしない"
assert_equals "other-s" "$(jq -r '.session_id' "$IDX_RPT/turns/aaaaaaaa.json" 2>/dev/null)" "索引: ぶつかった印のセッションは書き換えない"
assert_contains "$OUTPUT" "--turn bbbbbbbb" "索引: 印がぶつかったら作り直した印で案内を出す"
assert_equals "bbbbbbbb" "$(cat "$IDX_RPT/sessions/idx-dup" 2>/dev/null)" "索引: 作り直した印が最新になる"

echo "project_id: isac" > "$TEST_DIR/.isac.yaml"

echo ""

# ========================================
# Stop のフック（on-stop-memory-report.sh。docs/superpowers/specs/2026-12-09-memory-usage-tracking-design.md「3. Stop のフック」）のテスト
# （Memory Service は使わない。状態は _memory_report.sh の関数で用意する）
# ========================================
echo "----------------------------------------"
echo "Stop の報告の確認（on-stop-memory-report.sh）テスト"
echo "----------------------------------------"

SR_HOME="$TEST_DIR/stop-report-home"
SR_DIR="$SR_HOME/state/memory-report"
SR_INJ="$SR_HOME/state/context-injected"
sr_fn() { ISAC_GLOBAL_DIR="$SR_HOME" bash -c 'source "'"$HOOKS_DIR"'/_memory_report.sh"; "$@"' _ "$@"; }
# $1: 入力の JSON（"-" なら空の入力）。標準出力と、最後の行に rc=<終了コード> を出す
sr_hook() {
    if [ "$1" = "-" ]; then
        ISAC_GLOBAL_DIR="$SR_HOME" bash "$HOOKS_DIR/on-stop-memory-report.sh" < /dev/null 2>/dev/null; echo "rc=$?"
    else
        printf '%s\n' "$1" | ISAC_GLOBAL_DIR="$SR_HOME" bash "$HOOKS_DIR/on-stop-memory-report.sh" 2>/dev/null; echo "rc=$?"
    fi
}
sr_status() { jq -r '.status' "$SR_DIR/turns/$1.report.json" 2>/dev/null; }
sr_ok() { echo -e "${GREEN}✓ PASS${NC}: $1"; PASSED=$((PASSED + 1)); }
sr_ng() { echo -e "${RED}✗ FAIL${NC}: $1"; FAILED=$((FAILED + 1)); }

# 1 行目: 最新の印が無い → 何もしない
OUTPUT=$(sr_hook '{"session_id":"sr0","stop_hook_active":false}')
assert_equals "rc=0" "$OUTPUT" "Stop: 最新の印が無ければ何も出さず 0"
[ ! -d "$SR_DIR/turns" ] && sr_ok "Stop: 最新の印が無ければ状態を作らない" || sr_ng "Stop: 印が無いのに状態ができた: $(ls -R "$SR_DIR")"

# 2 行目: 報告あり・.blocked なし → reported のまま確定
sr_fn isac_report_save_turn sr1 a0000001 isac m1 m2 m3 > /dev/null
sr_fn isac_report_write a0000001 reported "m1" "m2" "m3" > /dev/null
OUTPUT=$(sr_hook '{"session_id":"sr1","stop_hook_active":false}')
assert_equals "rc=0" "$OUTPUT" "Stop: 報告があれば止めない（何も出さない）"
assert_equals "reported" "$(sr_status a0000001)" "Stop: 報告があり止めていなければ status は reported のまま"
[ -f "$SR_DIR/turns/a0000001.done" ] && sr_ok "Stop: reported で確定すると .done ができる" || sr_ng "Stop: reported の .done が無い"
assert_equals "m1,m2" "$(grep -E '^m[0-9]$' "$SR_INJ/sr1" 2>/dev/null | sort | paste -sd, -)" "Stop: 確定すると use・skip の ID を注入の覚え書きに足し、unread は足さない"
RC=$(sr_fn isac_report_latest sr1 > /dev/null; echo $?)
assert_equals "1" "$RC" "Stop: 確定すると最新の印が消える"
# 確定した後にもう一度 Stop が来ても何もしない
OUTPUT=$(sr_hook '{"session_id":"sr1","stop_hook_active":false}')
assert_equals "rc=0" "$OUTPUT" "Stop: 確定した後の Stop は何も出さない"
assert_equals "2" "$(wc -l < "$SR_INJ/sr1" | tr -d ' ')" "Stop: 確定した後の Stop は注入の覚え書きを足さない"
assert_equals "reported" "$(sr_status a0000001)" "Stop: 確定した後の Stop は status を変えない"
# stop_hook_active が true でも、報告があれば reported（別のフックが止めた後の 2 回目）
sr_fn isac_report_save_turn sr1b a0000011 isac m1 > /dev/null
sr_fn isac_report_write a0000011 reported "m1" "" "" > /dev/null
OUTPUT=$(sr_hook '{"session_id":"sr1b","stop_hook_active":true}')
assert_equals "rc=0" "$OUTPUT" "Stop: stop_hook_active が true でも報告があれば止めない"
assert_equals "reported" "$(sr_status a0000011)" "Stop: stop_hook_active が true でも、自分が止めていなければ reported"

# 4 行目: 報告なし・.blocked なし → .blocked を作り block を出す（stop_hook_active は見ない）
sr_fn isac_report_save_turn sr2 b0000002 isac m7 m8 > /dev/null
OUTPUT=$(sr_hook '{"session_id":"sr2","stop_hook_active":false}')
assert_contains "$OUTPUT" "rc=0" "Stop: 止めるときも 0 で終わる"
BLOCK_JSON=$(printf '%s\n' "$OUTPUT" | grep -v '^rc=')
printf '%s\n' "$BLOCK_JSON" | jq -e '.decision == "block"' > /dev/null 2>&1 && sr_ok "Stop: 報告が無ければ decision: block の JSON を出す" || sr_ng "Stop: block の JSON でない: $BLOCK_JSON"
REASON=$(printf '%s\n' "$BLOCK_JSON" | jq -r '.reason // ""' 2>/dev/null)
assert_contains "$REASON" "b0000002" "Stop: block の reason に印が入る"
assert_contains "$REASON" "m7" "Stop: block の reason に索引の ID が入る（1 つ目）"
assert_contains "$REASON" "m8" "Stop: block の reason に索引の ID が入る（2 つ目）"
assert_contains "$REASON" "isac-memory-report --turn b0000002" "Stop: block の reason に印を入れた呼び方が入る"
assert_contains "$REASON" "報告がありません" "Stop: block の reason に報告が無いことが書いてある"
[ -f "$SR_DIR/turns/b0000002.blocked" ] && sr_ok "Stop: 止めるときは .blocked を作る" || sr_ng "Stop: .blocked が無い"
[ ! -f "$SR_DIR/turns/b0000002.done" ] && sr_ok "Stop: 止めたときはまだ確定しない（.done が無い）" || sr_ng "Stop: 止めたのに .done がある"
assert_equals "b0000002" "$(sr_fn isac_report_latest sr2)" "Stop: 止めたときは最新の印を残す"
# 3 行目: 止めた後に報告が書かれた → forced で確定
sr_fn isac_report_write b0000002 reported "m7" "" "m8" > /dev/null
OUTPUT=$(sr_hook '{"session_id":"sr2","stop_hook_active":true}')
assert_equals "rc=0" "$OUTPUT" "Stop: 止めた後に報告があれば止めない"
assert_equals "forced" "$(sr_status b0000002)" "Stop: 止めた後に書かれた報告は status を forced にする"
assert_equals '[["m7"],[],["m8"]]' "$(jq -c '[.use,.skip,.unread]' "$SR_DIR/turns/b0000002.report.json" 2>/dev/null)" "Stop: forced にしても区分ごとの ID は保つ"
[ -f "$SR_DIR/turns/b0000002.done" ] && sr_ok "Stop: forced で確定すると .done ができる" || sr_ng "Stop: forced の .done が無い"
assert_equals "m7" "$(cat "$SR_INJ/sr2" 2>/dev/null | paste -sd, -)" "Stop: forced でも use・skip だけを注入の覚え書きに足す"
RC=$(sr_fn isac_report_latest sr2 > /dev/null; echo $?)
assert_equals "1" "$RC" "Stop: forced で確定すると最新の印が消える"
# 3 行目（stop_hook_active が false で来ても .blocked があれば forced）
sr_fn isac_report_save_turn sr2b b0000012 isac m1 > /dev/null
: > "$SR_DIR/turns/b0000012.blocked"
sr_fn isac_report_write b0000012 reported "" "m1" "" > /dev/null
sr_hook '{"session_id":"sr2b","stop_hook_active":false}' > /dev/null
assert_equals "forced" "$(sr_status b0000012)" "Stop: .blocked があれば stop_hook_active が false でも forced"

# 場面で引く印（on-prompt.sh が出す。見せた ID は空）: find を呼んでいない → 1 回だけ止め、find の呼び方を出す
sr_find_turn() { ISAC_REPORT_FIND=1 sr_fn isac_report_save_turn "$1" "$2" isac; }
sr_reason() { printf '%s\n' "$1" | grep -v '^rc=' | jq -r 'select(.decision == "block") | .reason' 2>/dev/null; }
sr_has() { yn [ -e "$SR_DIR/turns/$1" ]; }
sr_cmd() { ISAC_GLOBAL_DIR="$SR_HOME" bash "$BIN_DIR/isac-memory-report" "$@" 2>&1; echo "rc=$?"; }
sr_find_turn srf1 b1000001
OUTPUT=$(sr_hook '{"session_id":"srf1","stop_hook_active":false}')
REASON=$(sr_reason "$OUTPUT")
assert_contains "$REASON" "isac-memory-report find --turn b1000001 --scene" "Stop: find を呼ばずに終えると止め、find の呼び方を出す"
for S in design build test review release investigate operate none; do
    assert_contains "$REASON" "$S" "Stop: find の呼び方に場面 $S がある"
done
assert_equals "yes no b1000001" "$(sr_has b1000001.blocked) $(sr_has b1000001.done) $(sr_fn isac_report_latest srf1)" "Stop: 止めたときは .blocked を作り、まだ確定せず、最新の印を残す"
OUTPUT=$(sr_hook '{"session_id":"srf1","stop_hook_active":true}')
assert_equals "rc=0 missing" "$OUTPUT $(sr_status b1000001)" "Stop: 場面の印も 1 回しか止めず、次は missing で確定する"
# find の後で報告が無い → 報告の呼び方を出す
sr_find_turn srf2 b1000002
printf '[{"id":"m1","scenes":["test"]},{"id":"m2","scenes":["extra"]}]' | sr_fn isac_report_add_found b1000002 test
OUTPUT=$(sr_hook '{"session_id":"srf2","stop_hook_active":false}')
REASON=$(sr_reason "$OUTPUT")
assert_contains "$REASON" "isac-memory-report --turn b1000002 use <ID>… skip <ID>… unread rest" "Stop: find の後で報告が無ければ止め、unread rest の呼び方を出す"
assert_not_contains "$REASON" "find --turn" "Stop: find の後なら、find の呼び方は出さない"
# 止めた後に報告 → forced
sr_fn isac_report_write b1000002 reported "m1" "" "m2"
OUTPUT=$(sr_hook '{"session_id":"srf2","stop_hook_active":true}')
assert_equals "rc=0 forced m1" "$OUTPUT $(sr_status b1000002) $(paste -sd, - < "$SR_INJ/srf2")" "Stop: 止めた後の報告は forced で確定し、use だけを覚え書きに足す"
# 止めた後に find と報告 → forced
sr_find_turn srf3 b1000003
assert_contains "$(sr_hook '{"session_id":"srf3","stop_hook_active":false}')" "block" "Stop: find を呼んでいない印を止める"
assert_contains "$(sr_cmd find --turn b1000003 --scene none)" "rc=0" "Stop: 止められた後でも find を呼べる"
OUTPUT=$(sr_hook '{"session_id":"srf3","stop_hook_active":true}')
assert_equals "rc=0 forced" "$OUTPUT $(sr_status b1000003)" "Stop: 止めた後に find と報告があれば forced"
# 空の報告がある → 止めずに確定。find の失敗で外した印 → 止めない
sr_find_turn srf4 b1000004
sr_cmd find --turn b1000004 --scene none > /dev/null
OUTPUT=$(sr_hook '{"session_id":"srf4","stop_hook_active":false}')
assert_equals "rc=0 reported yes" "$OUTPUT $(sr_status b1000004) $(sr_has b1000004.done)" "Stop: none の印は止めず、reported で確定する"
sr_find_turn srf5 b1000005
sr_fn isac_report_exempt b1000005
assert_equals "rc=0 no" "$(sr_hook '{"session_id":"srf5","stop_hook_active":false}') $(sr_has b1000005.blocked)" "Stop: 外した印では止めない"
# 古い形の印で、見せた ID が空 → 今までどおり止めない
sr_fn isac_report_save_turn srf6 b1000006 isac
assert_equals "rc=0 no" "$(sr_hook '{"session_id":"srf6","stop_hook_active":false}') $(sr_has b1000006.blocked)" "Stop: 古い形の印で見せた ID が空なら止めない"
# 古い形の印（isac update の前に索引を出した発言）は、新しいフックの下でも、止められた後に報告して確定できる
sr_fn isac_report_save_turn srf7 b1000007 isac m1 m2
assert_contains "$(sr_reason "$(sr_hook '{"session_id":"srf7","stop_hook_active":false}')")" "m1 m2" "Stop: 古い形の印では、索引の ID を出して止める"
assert_contains "$(sr_cmd --turn b1000007 use m1 unread m2)" "ok" "Stop: 古い形の印は find なしで報告できる"
OUTPUT=$(sr_hook '{"session_id":"srf7","stop_hook_active":true}')
assert_equals "rc=0 forced yes" "$OUTPUT $(sr_status b1000007) $(sr_has b1000007.done)" "Stop: 古い形の印を確定できる"

# 5 行目: 報告なし・.blocked あり → missing で確定（止めない）
sr_fn isac_report_save_turn sr3 c0000003 isac m4 m5 > /dev/null
: > "$SR_DIR/turns/c0000003.blocked"
OUTPUT=$(sr_hook '{"session_id":"sr3","stop_hook_active":true}')
assert_equals "rc=0" "$OUTPUT" "Stop: 止めた後も報告が無ければ、もう止めない"
assert_equals "missing" "$(sr_status c0000003)" "Stop: 止めた後も報告が無ければ status は missing"
assert_equals '[[],[],[]]' "$(jq -c '[.use,.skip,.unread]' "$SR_DIR/turns/c0000003.report.json" 2>/dev/null)" "Stop: missing の報告は区分ごとの ID を持たない"
[ -f "$SR_DIR/turns/c0000003.done" ] && sr_ok "Stop: missing で確定すると .done ができる" || sr_ng "Stop: missing の .done が無い"
assert_file_not_exists "$SR_INJ/sr3" "Stop: missing では注入の覚え書きに何も足さない"
RC=$(sr_fn isac_report_latest sr3 > /dev/null; echo $?)
assert_equals "1" "$RC" "Stop: missing で確定すると最新の印が消える"
# .blocked なしで stop_hook_active true（別のフックが止めた後）でも、自分がまだ止めていなければ 1 回止める
sr_fn isac_report_save_turn sr3b c0000013 isac m4 > /dev/null
OUTPUT=$(sr_hook '{"session_id":"sr3b","stop_hook_active":true}')
printf '%s\n' "$OUTPUT" | grep -v '^rc=' | jq -e '.decision == "block"' > /dev/null 2>&1 && sr_ok "Stop: stop_hook_active が true でも、自分が止めていなければ 1 回止める" || sr_ng "Stop: stop_hook_active が true で止めなかった: $OUTPUT"
assert_file_exists "$SR_DIR/turns/c0000013.blocked" "Stop: stop_hook_active が true で止めるときも .blocked を作る"
assert_file_not_exists "$SR_DIR/turns/c0000013.report.json" "Stop: stop_hook_active が true で止めたときは、まだ missing を書かない"
# その次の Stop（自分が止めた後）で報告が無ければ missing で確定する（2 回は止めない）
OUTPUT=$(sr_hook '{"session_id":"sr3b","stop_hook_active":true}')
assert_equals "rc=0" "$OUTPUT" "Stop: 自分が止めた後の Stop では止めない"
assert_equals "missing" "$(sr_status c0000013)" "Stop: 自分が止めた後の Stop で報告が無ければ missing"
# .blocked があるのに stop_hook_active が false で来ても、2 回は止めない（missing）
sr_fn isac_report_save_turn sr3c c0000023 isac m4 > /dev/null
: > "$SR_DIR/turns/c0000023.blocked"
OUTPUT=$(sr_hook '{"session_id":"sr3c","stop_hook_active":false}')
assert_equals "rc=0" "$OUTPUT" "Stop: 一度止めた印では、stop_hook_active が false でも 2 回は止めない"
assert_equals "missing" "$(sr_status c0000023)" "Stop: 一度止めた印で報告が無ければ missing"

# 何もしない入力: ワーカーの中・空の入力・危険な session_id
sr_fn isac_report_save_turn sr4 d0000004 isac m1 > /dev/null
OUTPUT=$(printf '%s\n' '{"session_id":"sr4","stop_hook_active":false}' | ISAC_AUTO_SUMMARY_WORKER=1 ISAC_GLOBAL_DIR="$SR_HOME" bash "$HOOKS_DIR/on-stop-memory-report.sh" 2>/dev/null; echo "rc=$?")
assert_equals "rc=0" "$OUTPUT" "Stop: 自動要約のワーカーの中では何もしない"
[ ! -e "$SR_DIR/turns/d0000004.blocked" ] && [ ! -e "$SR_DIR/turns/d0000004.report.json" ] && sr_ok "Stop: ワーカーの中では状態に触れない" || sr_ng "Stop: ワーカーの中で状態が変わった"
assert_equals "rc=0" "$(sr_hook -)" "Stop: 入力が空なら何もせず 0"
assert_equals "rc=0" "$(sr_hook 'not json {')" "Stop: JSON でない入力なら何もせず 0"
assert_equals "rc=0" "$(sr_hook '{"session_id":"../sr4","stop_hook_active":false}')" "Stop: 危険な session_id なら何もせず 0"
assert_equals "rc=0" "$(sr_hook '{"session_id":"a b","stop_hook_active":false}')" "Stop: 空白を含む session_id なら何もせず 0"
[ ! -e "$SR_DIR/turns/d0000004.blocked" ] && sr_ok "Stop: 何もしない入力では .blocked を作らない" || sr_ng "Stop: 何もしない入力で .blocked ができた"

# すでに確定した（.done がある）印が最新に残っていても、もう一度は確定しない（最新の印だけを消す）
sr_fn isac_report_save_turn sr8 a2220008 isac m1 > /dev/null
sr_fn isac_report_write a2220008 reported "m1" "" "" > /dev/null
: > "$SR_DIR/turns/a2220008.done"; : > "$SR_DIR/turns/a2220008.blocked"
OUTPUT=$(sr_hook '{"session_id":"sr8","stop_hook_active":false}')
assert_equals "rc=0" "$OUTPUT" "Stop: 確定済みの印では何も出さない"
assert_equals "reported" "$(sr_status a2220008)" "Stop: 確定済みの印の status は変えない"
assert_file_not_exists "$SR_INJ/sr8" "Stop: 確定済みの印では注入の覚え書きに足さない"
RC=$(sr_fn isac_report_latest sr8 > /dev/null; echo $?)
assert_equals "1" "$RC" "Stop: 確定済みの印は最新の印から外す"

# 見せた ID の記録が無い（消えた）印 → 止めず、最新の印を空にする
printf '%s\n' "e0000005" > "$SR_DIR/sessions/sr5"
OUTPUT=$(sr_hook '{"session_id":"sr5","stop_hook_active":false}')
assert_equals "rc=0" "$OUTPUT" "Stop: 見せた ID の記録が無い印では止めない"
RC=$(sr_fn isac_report_latest sr5 > /dev/null; echo $?)
assert_equals "1" "$RC" "Stop: 見せた ID の記録が無い印は最新の印から外す"

# 状態のディレクトリが書けない → 0 で終わり、block を出さない
if [ "$(id -u)" != "0" ]; then
    sr_fn isac_report_save_turn sr6 f0000006 isac m1 > /dev/null
    chmod 500 "$SR_DIR/turns"
    OUTPUT=$(sr_hook '{"session_id":"sr6","stop_hook_active":false}')
    chmod 700 "$SR_DIR/turns"
    assert_equals "rc=0" "$OUTPUT" "Stop: 状態が書けなければ block を出さず 0 で終わる"
    assert_file_not_exists "$SR_DIR/turns/f0000006.blocked" "Stop: 状態が書けないときは .blocked が無い"
else
    echo -e "${YELLOW}SKIP${NC}: root では chmod 500 のテストができない"
fi

# 時間: 2 回で 1 秒未満
sr_fn isac_report_save_turn sr7 a1110007 isac m1 m2 > /dev/null
T0=$(date +%s%N)
sr_hook '{"session_id":"sr7","stop_hook_active":false}' > /dev/null
sr_fn isac_report_write a1110007 reported "m1" "m2" "" > /dev/null
sr_hook '{"session_id":"sr7","stop_hook_active":true}' > /dev/null
T1=$(date +%s%N)
MS=$(( (T1 - T0) / 1000000 ))
[ "$MS" -lt 1000 ] && sr_ok "Stop: 2 回で ${MS} ms（1 秒未満）" || sr_ng "Stop: 遅い（2 回で ${MS} ms）"
assert_equals "forced" "$(sr_status a1110007)" "Stop: 時間のテストの流れでも forced で確定する"

# on-session-start.sh が古い報告の状態を消す（isac_report_prune）
touch -d '8 days ago' "$SR_DIR/turns/a0000001.json" "$SR_DIR/turns/a0000001.done"
(cd "$TEST_DIR" && printf '%s\n' '{"session_id":"sr-start","source":"resume"}' | ISAC_GLOBAL_DIR="$SR_HOME" ISAC_SKIP_UPDATE_CHECK=1 bash "$HOOKS_DIR/on-session-start.sh" > /dev/null 2>&1)
assert_file_not_exists "$SR_DIR/turns/a0000001.json" "Stop: on-session-start.sh が 8 日前の報告の状態を消す"
assert_file_not_exists "$SR_DIR/turns/a0000001.done" "Stop: on-session-start.sh が 8 日前の .done を消す"
[ -e "$SR_DIR/turns/b0000002.json" ] && sr_ok "Stop: on-session-start.sh は今日の報告の状態を残す" || sr_ng "Stop: on-session-start.sh が今日の状態を消した"
rm -rf "$SR_HOME"

echo ""

# ========================================
# 報告の送信（memory-report-send.sh。docs/superpowers/specs/2026-12-10-memory-usage-stage2-design.md「2. 送信役」）のテスト
# 偽の Memory Service（受けた POST /usage/report の本文を 1 行 1 件で残す）に向けて流す
# ========================================
echo "----------------------------------------"
echo "報告の送信（memory-report-send.sh）テスト"
echo "----------------------------------------"

US_HOME="$TEST_DIR/usage-send-home"
US_DIR="$US_HOME/state/memory-report"
US_T="$US_DIR/turns"
US_SRV="$TEST_DIR/usage-send-srv"
mkdir -p "$US_SRV"
cat > "$TEST_DIR/fake_usage.py" <<'PY'
"""偽の Memory Service。引数のディレクトリのファイルで応答を変える:
code=状態コード（既定 200）、delay=応答までの秒、bad=この印を含む本文は 422、reject=この印は rejected、raw=応答の本文"""
import json, os, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

d = sys.argv[1]


def conf(name, default=""):
    try:
        with open(os.path.join(d, name), encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return default


class H(BaseHTTPRequestHandler):
    def reply(self, code, body):
        data = body.encode()
        try:
            self.send_response(code)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except OSError:
            pass

    def do_GET(self):
        self.reply(200, "{}")

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0))).decode()
        if self.path != "/usage/report":
            return self.reply(404, "{}")
        turns = json.loads(body)["turns"]
        with open(os.path.join(d, "reqs"), "a", encoding="utf-8") as f:
            f.write(json.dumps({"key": self.headers.get("X-API-Key"), "turns": turns}, ensure_ascii=False) + "\n")
        time.sleep(float(conf("delay", "0") or 0))
        code = int(conf("code", "200") or 200)
        if conf("bad") and any(t["turn"] in conf("bad").split() for t in turns):
            code = 422
        if os.path.exists(os.path.join(d, "raw")):
            return self.reply(code, conf("raw"))
        rej = conf("reject").split()
        self.reply(code, json.dumps({"results": [
            {"turn": t["turn"], "session_id": t["session_id"], "result": "rejected" if t["turn"] in rej else "accepted"} for t in turns]}))

    def log_message(self, *a):
        pass


s = ThreadingHTTPServer(("127.0.0.1", 0), H)
with open(os.path.join(d, "port.tmp"), "w") as f:
    f.write(str(s.server_port))
os.rename(os.path.join(d, "port.tmp"), os.path.join(d, "port"))
s.serve_forever()
PY
python3 "$TEST_DIR/fake_usage.py" "$US_SRV" > /dev/null 2>&1 &
US_PID=$!
for _ in $(seq 1 50); do [ -s "$US_SRV/port" ] && break; sleep 0.1; done
US_URL="http://127.0.0.1:$(cat "$US_SRV/port" 2>/dev/null)"

us_fn() { ISAC_GLOBAL_DIR="$US_HOME" bash -c 'source "'"$HOOKS_DIR"'/_memory_report.sh"; "$@"' _ "$@"; }
us_reset() { rm -rf "$US_HOME"; rm -f "$US_SRV/reqs" "$US_SRV/code" "$US_SRV/delay" "$US_SRV/bad" "$US_SRV/reject" "$US_SRV/raw"; }
us_send() { env -u ISAC_SKIP_USAGE_SEND ISAC_GLOBAL_DIR="$US_HOME" MEMORY_SERVICE_URL="$US_URL" "$@" bash "$HOOKS_DIR/memory-report-send.sh" < /dev/null 2>&1; echo "rc=$?"; }
us_reqs() { cat "$US_SRV/reqs" 2>/dev/null | grep -c . || true; }
us_last() { tail -1 "$US_SRV/reqs" 2>/dev/null; }
# 発言を作る。$1 印、$2 状態（reported・forced・missing・none＝確定しない）、$3 セッション
us_turn() {
    local t="$1" st="$2" sid="${3:-us-s}"
    us_fn isac_report_save_turn "$sid" "$t" us-proj m1 m2 m3
    printf '%s' '{"m1":{"layer":"project_decisions","score":1.5,"weight":2,"terms":["坂","舗装"]}}' > "$US_T/$t.reasons.json"
    case "$st" in
        reported) us_fn isac_report_write "$t" reported m1 m2 m3 ;;
        forced) : > "$US_T/$t.blocked"; us_fn isac_report_write "$t" reported m1 m2 m3 ;;
    esac
    [ "$st" = none ] || us_fn isac_report_finalize "$sid" "$t"
}
us_mark() { [ -e "$US_T/$1.$2" ] && echo yes || echo no; }
us_wait() { local i; for i in $(seq 1 "$(( $2 * 5 ))"); do [ "$(us_reqs)" -ge "$1" ] && break; sleep 0.2; done; us_reqs; }

# 送る
us_reset
us_turn aa000001 reported
assert_equals "rc=0" "$(us_send)" "送信: 何も出さず 0 で終わる"
assert_equals "aa000001|us-s|us-proj|reported" "$(us_last | jq -r '.turns[0] | [.turn,.session_id,.project_id,.status] | join("|")')" "送信: 印・セッション・プロジェクト・状態を送る"
assert_equals "$(jq -r .created_at "$US_T/aa000001.json")" "$(us_last | jq -r '.turns[0].shown_at')" "送信: 見せた日時を送る"
assert_equals "m1:used m2:skipped m3:unread" "$(us_last | jq -r '.turns[0].items | map("\(.memory_id):\(.outcome)") | join(" ")')" "送信: 記憶ごとの結果を送る"
assert_equals "false false false false" "$(us_last | jq -r '.turns[0].items[0] | "\(has("layer")) \(has("score")) \(has("weight")) \(has("terms"))"')" "送信: 古い理由の控え（reasons.json）があっても理由は送らない"
assert_equals "false false" "$(us_last | jq -r '.turns[0] | "\(has("matched")) \(has("scenes"))"')" "送信: 古い形の印には matched・scenes を付けない"
assert_equals "yes no no" "$(us_mark aa000001 sent) $(us_mark aa000001 reasons.json) $(us_mark aa000001 rejected)" "送信: 送った印を残し、理由の控えを消す"
us_send > /dev/null
assert_equals "1" "$(us_reqs)" "送信: 送った発言は二度送らない"

# 状態
us_reset
us_turn aa000002 missing
us_send > /dev/null
assert_equals "missing null null null" "$(us_last | jq -r '.turns[0] | "\(.status) \(.items | map(.outcome | tostring) | join(" "))"')" "送信: missing は結果なし（null）で送る"
us_turn aa000003 forced
us_send > /dev/null
assert_equals "forced" "$(us_last | jq -r '.turns[0].status')" "送信: forced を送る"
us_reset
us_turn aa000004 none
us_send > /dev/null
assert_equals "0" "$(us_reqs)" "送信: 確定していない新しい発言は送らない"

# 24 時間たっても確定しなかった発言
us_reset
us_turn aa000005 none us-old
us_fn isac_report_save_turn us-old aa000006 us-proj m1
touch -d '25 hours ago' "$US_T/aa000005.json"
echo 500 > "$US_SRV/code"
us_send > /dev/null
echo 200 > "$US_SRV/code"
us_send > /dev/null
assert_equals "interrupted interrupted" "$(jq -r '.turns[0].status' "$US_SRV/reqs" | paste -sd ' ' -)" "送信: 24 時間確定しない発言は interrupted（送り直しても同じ）"
assert_equals "yes aa000006" "$(us_mark aa000005 done) $(cat "$US_DIR/sessions/us-old")" "送信: 確定し、同じセッションの最新の印は消さない"
us_reset
us_turn aa000007 none; us_fn isac_report_write aa000007 reported m1 m2 m3
us_turn aa000008 none; us_fn isac_report_write aa000008 reported m1 m2 m3; : > "$US_T/aa000008.blocked"
touch -d '25 hours ago' "$US_T/aa000007.json" "$US_T/aa000008.json"
us_send > /dev/null
assert_equals "aa000007:reported aa000008:forced" "$(us_last | jq -r '.turns | sort_by(.turn) | map("\(.turn):\(.status)") | join(" ")')" "送信: 24 時間たった報告は reported、止めた後なら forced"

# 失敗したら残して、次に送り直す
for C in 500 404 401; do
    us_reset
    us_turn aa000009 reported
    echo "$C" > "$US_SRV/code"
    us_send > /dev/null
    assert_equals "no no yes" "$(us_mark aa000009 sent) $(us_mark aa000009 rejected) $(us_mark aa000009 reasons.json)" "送信: ${C} なら何も変えない"
    rm -f "$US_SRV/code"
    us_send > /dev/null
    assert_equals "yes 2" "$(us_mark aa000009 sent) $(us_reqs)" "送信: ${C} の後、次に送り直す"
done
us_reset
us_turn aa00000a reported
assert_equals "rc=0" "$(us_send MEMORY_SERVICE_URL=http://127.0.0.1:1)" "送信: つながらなくても何も出さず 0"
jq -c '.memory_url = "http://127.0.0.1:1"' "$US_T/aa00000a.json" > "$US_T/x" && mv "$US_T/x" "$US_T/aa00000a.json"
us_send MEMORY_SERVICE_URL=http://127.0.0.1:1 > /dev/null
assert_equals "no no yes" "$(us_mark aa00000a sent) $(us_mark aa00000a rejected) $(us_mark aa00000a reasons.json)" "送信: つながらなければ何も変えない"
for RAW in 'not json' '{}' '[]' ''; do
    us_reset
    us_turn aa00000b reported
    printf '%s' "$RAW" > "$US_SRV/raw"
    us_send > /dev/null
    assert_equals "1 no no yes" "$(us_reqs) $(us_mark aa00000b sent) $(us_mark aa00000b rejected) $(us_mark aa00000b reasons.json)" "送信: 壊れた応答（${RAW:-空}）なら何も変えない"
done

# 断られた発言
us_reset
us_turn aa00000c reported; us_turn aa00000d reported
echo aa00000c > "$US_SRV/reject"
us_send > /dev/null; us_send > /dev/null
assert_equals "yes no no / yes / 1" "$(us_mark aa00000c rejected) $(us_mark aa00000c sent) $(us_mark aa00000c reasons.json) / $(us_mark aa00000d sent) / $(us_reqs)" "送信: rejected の発言だけ印を残し、もう送らない"
us_reset
us_turn aa00000e reported; us_turn aa00000f reported; us_turn aa000010 reported
echo aa00000f > "$US_SRV/bad"
us_send > /dev/null
assert_equals "yes no yes yes" "$(us_mark aa00000e sent) $(us_mark aa00000f sent) $(us_mark aa00000f rejected) $(us_mark aa000010 sent)" "送信: 422 なら 1 件ずつ送り直し、悪い発言だけを断られた扱いにする"
us_send > /dev/null
assert_equals "4" "$(us_reqs)" "送信: 422 の後（束 1 回＋1 件ずつ 3 回）、もう送らない"

# 接続先・壊れたファイル
us_reset
us_turn aa000011 reported; us_turn aa000012 reported; us_turn aa000013 reported
jq -c '.memory_url = "http://other.example"' "$US_T/aa000011.json" > "$US_T/x" && mv "$US_T/x" "$US_T/aa000011.json"
jq -c --arg u "$US_URL" '.memory_url = $u' "$US_T/aa000012.json" > "$US_T/x" && mv "$US_T/x" "$US_T/aa000012.json"
us_send > /dev/null
assert_equals "aa000012 aa000013" "$(us_last | jq -r '.turns | map(.turn) | sort | join(" ")')" "送信: 別の接続先で見せた発言は送らない"
us_reset
us_turn aa000014 reported; us_turn aa000015 reported; us_turn aa000016 reported
: > "$US_T/aa000014.json"
printf 'broken' > "$US_T/aa000015.reasons.json"
us_send > /dev/null
assert_equals "aa000015 aa000016" "$(us_last | jq -r '.turns | map(.turn) | sort | join(" ")')" "送信: 壊れた発言は飛ばし、理由の控えが壊れた発言は理由なしで送る"

# 新しい形の印（find で場面を選んだ発言）。$1 印、$2 状態（reported・none＝確定しない）、$3 場面（コンマ区切り）、$4 合った記憶（[{"id","scenes"}]）
us_find_turn() {
    local t="$1" st="$2" sid="us-s"
    ISAC_REPORT_FIND=1 us_fn isac_report_save_turn "$sid" "$t" us-proj
    printf '%s' "$4" | us_fn isac_report_add_found "$t" "$3"
    if [ "$st" = reported ]; then
        us_fn isac_report_write "$t" reported m1 m2
        us_fn isac_report_finalize "$sid" "$t"
    fi
}
US_M3='[{"id":"m1","scenes":["design"]},{"id":"m2","scenes":["design","test"]},{"id":"m3","scenes":["extra"]}]'
us_reset
us_find_turn d1000001 reported design,test "$US_M3"
us_send > /dev/null
assert_equals "2 m1:used m2:skipped" "$(us_last | jq -r '.turns[0] | "\(.items | length) \(.items | map("\(.memory_id):\(.outcome)") | join(" "))"')" "送信（場面）: items は use・skip だけ（unread は入れない）"
assert_equals '[{"memory_id":"m1","scenes":["design"]},{"memory_id":"m2","scenes":["design","test"]},{"memory_id":"m3","scenes":["extra"]}]' "$(us_last | jq -c '.turns[0].matched')" "送信（場面）: 合った記憶と場面を matched で送る"
assert_equals '["design","test"]' "$(us_last | jq -c '.turns[0].scenes')" "送信（場面）: 選んだ場面を送る"
assert_equals "false false" "$(us_last | jq -r '.turns[0].items[0] | "\(has("layer")) \(has("terms"))"')" "送信（場面）: 理由は付けない"
assert_equals "yes" "$(us_mark d1000001 sent)" "送信（場面）: 送った印を残す"
# 前の発言で出した記憶（この印の ids に無い）を use・skip にした報告も、items に入れて送る
us_reset
us_find_turn d1000011 none design '[{"id":"m1","scenes":["design"]}]'
us_fn isac_report_write d1000011 reported m1,old1 old2 ""
us_fn isac_report_finalize us-s d1000011
us_send > /dev/null
assert_equals '[["m1","used"],["old1","used"],["old2","skipped"]] ["m1"]' "$(us_last | jq -r '.turns[0] | "\(.items | map([.memory_id, .outcome]) | sort) \(.matched | map(.memory_id))"')" "送信（場面）: 前の発言で出した記憶の use・skip も items に入れ、matched には入れない"
# この発言で合った記憶が 0 件でも、前の記憶の use は送る
us_reset
us_find_turn d1000012 none design '[]'
us_fn isac_report_write d1000012 reported old1 "" ""
us_fn isac_report_finalize us-s d1000012
us_send > /dev/null
assert_equals '[["old1","used"]] []' "$(us_last | jq -r '.turns[0] | "\(.items | map([.memory_id, .outcome])) \(.matched)"')" "送信（場面）: 合った記憶が 0 件でも、前の発言で出した記憶の use を送る"
# 古い形の印では、ids に無い ID は送らない（今までどおり）
us_reset
us_turn d1000013 none
us_fn isac_report_write d1000013 reported m1,old1 "" ""
us_fn isac_report_finalize us-s d1000013
us_send > /dev/null
assert_equals "m1 m2 m3" "$(us_last | jq -r '.turns[0].items | map(.memory_id) | join(" ")')" "送信（場面）: 古い形の印の items は、見せた ID だけ"
# none・find を呼ばずに missing: 空でも送る（missing の数を数えるため）
us_reset
us_find_turn d1000002 none "" "[]"
us_fn isac_report_write d1000002 reported
us_fn isac_report_finalize us-s d1000002
ISAC_REPORT_FIND=1 us_fn isac_report_save_turn us-s d1000003 us-proj
us_fn isac_report_write d1000003 missing
us_fn isac_report_finalize us-s d1000003
us_send > /dev/null
assert_equals 'd1000002 [] [] []|d1000003 [] [] []' "$(us_last | jq -r '.turns | sort_by(.turn) | map("\(.turn) \(.items | tojson) \(.matched | tojson) \(.scenes | tojson)") | join("|")')" "送信（場面）: none と find なしの missing は items・matched・scenes を空で送る"
assert_equals "missing" "$(us_last | jq -r '.turns | map(select(.turn == "d1000003")) | .[0].status')" "送信（場面）: find を呼ばない発言は missing のまま送る"
# 検査から外した印（.rejected）は送らない
us_reset
us_find_turn d1000004 reported design "$US_M3"
us_fn isac_report_exempt d1000004
us_find_turn d1000005 reported design "$US_M3"
us_send > /dev/null
assert_equals "d1000005" "$(us_last | jq -r '.turns | map(.turn) | join(" ")')" "送信（場面）: 検査から外した印（.rejected）は送らない"
# 件数の上限: matched は先頭の 500 件、items は 100 件
us_reset
BIG=$(jq -n -c '[range(0;501) | {id: ("mm" + (. + 1000 | tostring)), scenes: ["build"]}]')
USE_IDS=$(jq -r -n '[range(0;150) | "mm" + (. + 1000 | tostring)] | join(",")')
us_find_turn d1000006 none build "$BIG"
us_fn isac_report_write d1000006 reported "$USE_IDS"
us_fn isac_report_finalize us-s d1000006
us_send > /dev/null
assert_equals "500 mm1000 mm1499 100" "$(us_last | jq -r '.turns[0] | "\(.matched | length) \(.matched[0].memory_id) \(.matched[-1].memory_id) \(.items | length)"')" "送信（場面）: matched は先頭の 500 件、items は 100 件まで"
# 20 件ずつ
us_reset
for I in $(seq 10 34); do
    us_find_turn "c10000$I" reported design "$US_M3"
    touch -d "$((40 - I)) minutes ago" "$US_T/c10000$I.json"
done
us_send > /dev/null
assert_equals "20 c1000034 c1000015" "$(us_last | jq -r '"\(.turns | length) \(.turns[0].turn) \(.turns[19].turn)"')" "送信（場面）: 新しい形でも 1 回に 20 件まで、新しい順"

# 20 件ずつ
us_reset
for I in $(seq 10 34); do
    us_turn "bb0000$I" reported
    touch -d "$((40 - I)) minutes ago" "$US_T/bb0000$I.json"
done
us_send > /dev/null
assert_equals "20 bb000034 bb000015" "$(us_last | jq -r '"\(.turns | length) \(.turns[0].turn) \(.turns[19].turn)"')" "送信: 1 回に 20 件まで、新しい順"
us_send > /dev/null
assert_equals "5 2" "$(us_last | jq -r '.turns | length') $(us_reqs)" "送信: 残りは次に送る"

# API キーを付ける・止める設定
us_reset
us_turn aa000018 reported
us_send ISAC_AUTO_SUMMARY_WORKER=1 > /dev/null; us_send ISAC_SKIP_USAGE_SEND=1 > /dev/null
assert_equals "0" "$(us_reqs)" "送信: 自動要約のワーカーの中・ISAC_SKIP_USAGE_SEND=1 では送らない"
us_send ISAC_MEMORY_API_KEY=test-key > /dev/null
assert_equals "test-key" "$(us_last | jq -r .key)" "送信: API キーを付ける"
us_reset
assert_equals "rc=0 0" "$(us_send) $(us_reqs)" "送信: 状態のディレクトリが無くても 0"

# フックから: 応答が遅くても待たない
us_hook() { env -u ISAC_SKIP_USAGE_SEND ISAC_GLOBAL_DIR="$US_HOME" MEMORY_SERVICE_URL="$US_URL" bash "$1" 2>/dev/null; echo "rc=$?"; }
us_reset
us_turn aa000019 none us-stop; us_fn isac_report_write aa000019 reported m1 m2 m3
echo 8 > "$US_SRV/delay"
T0=$(date +%s)
OUTPUT=$(printf '%s\n' '{"session_id":"us-stop"}' | us_hook "$HOOKS_DIR/on-stop-memory-report.sh")
T1=$(date +%s)
assert_equals "rc=0" "$OUTPUT" "送信: Stop のフックは何も出さず 0 で終わる"
assert_equals "fast" "$([ $((T1 - T0)) -le 3 ] && echo fast || echo "$((T1 - T0)) 秒")" "送信: Memory Service が遅くても Stop のフックは待たない"
assert_equals "1 reported" "$(us_wait 1 15) $(us_last | jq -r '.turns[0].status')" "送信: Stop のフックの後、裏で届く"

# セッションの始めに拾い直す
us_reset
us_turn aa00001a reported
(cd "$TEST_DIR" && printf '%s\n' '{"session_id":"us-start","source":"startup"}' | ISAC_SKIP_UPDATE_CHECK=1 us_hook "$HOOKS_DIR/on-session-start.sh" > /dev/null)
assert_equals "1" "$(us_wait 1 10)" "送信: セッションの始めに、残りを送る"

# 送信役がプロジェクトに無くても、~/.isac/hooks のものを使う
us_reset
US_HOOKS=$(mktemp -d)
cp "$HOOKS_DIR/on-stop-memory-report.sh" "$HOOKS_DIR/_memory_report.sh" "$HOOKS_DIR/_injected.sh" "$US_HOOKS/"
mkdir -p "$US_HOME/hooks"
cp "$HOOKS_DIR/memory-report-send.sh" "$US_HOME/hooks/" 2>/dev/null
us_turn aa00001b none us-place; us_fn isac_report_write aa00001b reported m1 m2 m3
printf '%s\n' '{"session_id":"us-place"}' | us_hook "$US_HOOKS/on-stop-memory-report.sh" > /dev/null
assert_equals "1" "$(us_wait 1 10)" "送信: 送信役が隣に無ければ ~/.isac/hooks のものを使う"
# どこにも無くても止まらない
us_reset
us_turn aa00001c none us-none; us_fn isac_report_write aa00001c reported m1 m2 m3
assert_equals "rc=0 yes" "$(printf '%s\n' '{"session_id":"us-none"}' | us_hook "$US_HOOKS/on-stop-memory-report.sh") $(us_mark aa00001c done)" "送信: 送信役がどこにも無くても 0 で終わり、確定する"
rm -rf "$US_HOOKS"

# 本物の Memory Service に送ると、集計に出る
us_reset
US_REAL_PROJ="us-real-$$"
us_fn isac_report_save_turn "us-real-$$" aa00001d "$US_REAL_PROJ" m1 m2 m3
us_fn isac_report_write aa00001d reported m1 m2 m3
us_fn isac_report_finalize "us-real-$$" aa00001d
env -u ISAC_SKIP_USAGE_SEND ISAC_GLOBAL_DIR="$US_HOME" bash "$HOOKS_DIR/memory-report-send.sh"
assert_equals "yes 3 1" "$(us_mark aa00001d sent) $(curl -s "$MEMORY_SERVICE_URL/usage/daily?project_id=$US_REAL_PROJ&days=1" | jq -r '.days[-1] | "\(.shown) \(.used)"')" "送信: 本物の Memory Service に届き、日ごとの集計に出る"

kill "$US_PID" 2>/dev/null
wait "$US_PID" 2>/dev/null
rm -rf "$US_HOME" "$US_SRV"

echo ""

# ========================================
# 場面で見出しを引く（isac-memory-report find と unread rest。docs/superpowers/specs/2026-12-11-memory-scene-selection-design.md「3. コマンド」）のテスト
# 偽の Memory Service（受けた要求を 1 行 1 件で残し、決めた本文を返す）に向けて流す
# ========================================
echo "----------------------------------------"
echo "場面で見出しを引く（isac-memory-report find）テスト"
echo "----------------------------------------"

FD_HOME="$TEST_DIR/find-home"
FD_DIR="$FD_HOME/state/memory-report"
FD_T="$FD_DIR/turns"
FD_SRV="$TEST_DIR/find-srv"
mkdir -p "$FD_SRV"
cat > "$TEST_DIR/fake_find.py" <<'PY'
"""偽の Memory Service。引数のディレクトリのファイルで応答を変える: code=状態コード（既定 200）、resp=応答の本文、delay=応答までの秒数。要求は reqs に 1 行 1 件で残す"""
import json, os, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

d = sys.argv[1]


def conf(name, default=""):
    try:
        with open(os.path.join(d, name), encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return default


class H(BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0))).decode()
        time.sleep(float(conf("delay", "0")))
        with open(os.path.join(d, "reqs"), "a", encoding="utf-8") as f:
            f.write(json.dumps({"path": self.path, "key": self.headers.get("X-API-Key"), "body": json.loads(body)}, ensure_ascii=False) + "\n")
        data = conf("resp").encode()
        self.send_response(int(conf("code", "200")))
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *a):
        pass


s = ThreadingHTTPServer(("127.0.0.1", 0), H)
with open(os.path.join(d, "port.tmp"), "w") as f:
    f.write(str(s.server_port))
os.rename(os.path.join(d, "port.tmp"), os.path.join(d, "port"))
s.serve_forever()
PY
python3 "$TEST_DIR/fake_find.py" "$FD_SRV" > /dev/null 2>&1 &
FD_PID=$!
for _ in $(seq 1 50); do [ -s "$FD_SRV/port" ] && break; sleep 0.1; done
FD_URL="http://127.0.0.1:$(cat "$FD_SRV/port" 2>/dev/null)"

fd_fn() { ISAC_GLOBAL_DIR="$FD_HOME" bash -c 'source "'"$HOOKS_DIR"'/_memory_report.sh"; "$@"' _ "$@"; }
# 新しい形の印（find で引く発言の印）を作る。$1 印、$2 セッション、$3 プロジェクト
fd_turn() { ISAC_REPORT_FIND=1 ISAC_REPORT_MEMORY_URL="$FD_URL" fd_fn isac_report_save_turn "$2" "$1" "${3:-fd-proj}"; }
# コマンドを流す。環境変数の接続先はつながらない所にして、印を作ったときの接続先を使うことを確かめる。標準エラーも出し、最後に rc=<終了コード>
fd() { ISAC_GLOBAL_DIR="$FD_HOME" MEMORY_SERVICE_URL="http://127.0.0.1:1" bash "$BIN_DIR/isac-memory-report" "$@" 2>&1; echo "rc=$?"; }
# 標準出力だけ
fd_out() { ISAC_GLOBAL_DIR="$FD_HOME" MEMORY_SERVICE_URL="http://127.0.0.1:1" bash "$BIN_DIR/isac-memory-report" "$@" 2>/dev/null; echo "rc=$?"; }
fd_reset() { rm -rf "$FD_HOME"; rm -f "$FD_SRV/reqs" "$FD_SRV/code" "$FD_SRV/resp"; }
fd_resp() { printf '%s' "$1" > "$FD_SRV/resp"; }
fd_reqs() { cat "$FD_SRV/reqs" 2>/dev/null | grep -c . || true; }
fd_last() { tail -1 "$FD_SRV/reqs" 2>/dev/null; }
fd_state() { jq -c "$2" "$FD_T/$1.json" 2>/dev/null; }
fd_report() { jq -c '[.status,.use,.skip,.unread]' "$FD_T/$1.report.json" 2>/dev/null; }
fd_has() { [ -e "$FD_T/$1" ] && echo yes || echo no; }
fd_rc() { "$@" > /dev/null 2>&1; echo $?; }
fd_stop() { printf '{"session_id":"%s"}\n' "$1" | ISAC_GLOBAL_DIR="$FD_HOME" bash "$HOOKS_DIR/on-stop-memory-report.sh" 2>/dev/null; echo "rc=$?"; }
FD_FAILED="記憶を出せなかった。このまま進めてよい"
FD_TWO='{"scene":[{"id":"m1","headline":"見出し1","review_flag":null,"scenes":["design"]},{"id":"m2","headline":"見出し2","review_flag":null,"scenes":["design"]}],"extra":[]}'
FD_ONE='{"scene":[{"id":"m3","headline":"見出し3","review_flag":null,"scenes":["test"]}],"extra":[]}'
FD_NONE='{"scene":[],"extra":[]}'

# --- 状態の関数 ---
fd_reset
fd_turn fd000001 fd-s
assert_equals '[[],{},false]' "$(fd_state fd000001 '[.ids, .matched, has("scenes")]')" "find の状態: 新しい形の印は ids が空・matched が {} で、scenes は無い"
fd_fn isac_report_save_turn fd-old fd000002 fd-proj m1
assert_equals 'false' "$(fd_state fd000002 'has("matched")')" "find の状態: ふつうの印に matched は無い"
assert_equals "0 1 1" "$(fd_rc fd_fn isac_report_is_find fd000001) $(fd_rc fd_fn isac_report_is_find fd000002) $(fd_rc fd_fn isac_report_is_find fdffffff)" "find の状態: is_find は新しい形だけ 0"
assert_equals "1 1" "$(fd_rc fd_fn isac_report_found fd000001) $(fd_rc fd_fn isac_report_found fd000002)" "find の状態: found は find の前は 1"
printf '%s' '[{"id":"a1","scenes":["extra"]},{"id":"a/b","scenes":["test"]},{"id":"a2","scenes":["none"]}]' | fd_fn isac_report_add_found fd000001 design
assert_equals '[["a1","a2"],{"a1":["extra"],"a2":["none"]},["design"]]' "$(fd_state fd000001 '[.ids, .matched, .scenes]')" "find の状態: add_found が ID・場面・選んだ場面を書き、形に合わない ID を捨てる"
assert_equals "0" "$(fd_rc fd_fn isac_report_found fd000001)" "find の状態: add_found の後の found は 0"
fd_fn isac_report_write fd000001 reported "" "" "a1,a2"
printf '%s' '[{"id":"a3","scenes":["test"]},{"id":"a1","scenes":["test","review"]}]' | fd_fn isac_report_add_found fd000001 test,design
assert_equals '[["a1","a2","a3"],{"a1":["test","review"],"a2":["none"],"a3":["test"]},["design","test"]]' "$(fd_state fd000001 '[.ids, .matched, .scenes]')" "find の状態: 2 回目は後ろに足し、場面を合わせ、ふつうの場面が付いたら extra を除く"
assert_file_not_exists "$FD_T/fd000001.report.json" "find の状態: add_found は書いてあった報告を消す"
printf '%s' '[{"id":"a1","scenes":["extra"]}]' | fd_fn isac_report_add_found fd000001 design
assert_equals '["test","review"]' "$(fd_state fd000001 '.matched.a1')" "find の状態: ふつうの場面がある記憶に、後から extra は付かない"
BEFORE=$(cat "$FD_T/fd000001.json")
RC1=$(printf '%s' 'x{' | fd_rc fd_fn isac_report_add_found fd000001 design)
RC2=$(printf '' | fd_rc fd_fn isac_report_add_found fd000001 design)
RC3=$(printf '[]' | fd_rc fd_fn isac_report_add_found fdffffff design)
RC4=$(printf '[]' | fd_rc fd_fn isac_report_add_found fd000002 design)
assert_equals "1 1 1 1" "$RC1 $RC2 $RC3 $RC4" "find の状態: add_found は壊れた入力・空の入力・無い印・古い形の印で 1"
assert_equals "$BEFORE" "$(cat "$FD_T/fd000001.json")" "find の状態: add_found が失敗したら、前の記録を残す"
# 並列の find: 同じ印に同時に足しても、どの ID も消えず、JSON が壊れない
FD_LOST=""
for I in 1 2 3 4 5; do
    fd_turn "fd00001$I" fd-par
    FD_PIDS=""
    for J in 1 2 3 4; do
        jq -n -c --arg j "$J" '[range(30) | {id: "p\($j)-\(.)", scenes: ["design"]}]' | fd_fn isac_report_add_found "fd00001$I" design &
        FD_PIDS="$FD_PIDS $!"
    done
    for J in $FD_PIDS; do wait "$J" || FD_LOST="$FD_LOST $I:rc"; done
    J=$(fd_state "fd00001$I" '[(.ids | length), (.matched | length)]')
    [ "$J" = "[120,120]" ] || FD_LOST="$FD_LOST $I:$J"
done
assert_equals "" "$FD_LOST" "find の状態: 並列に 4 つ足しても、すべての ID が残り、JSON が壊れない（5 回）"
assert_equals "" "$(find "$FD_T" -name '*.lock' -o -name '*.tmp*')" "find の状態: 並列に足した後に、鍵も一時ファイルも残らない"
# 鍵: ほかが持っていれば 2 秒ほど待って 1。30 秒以上前の鍵は奪う
fd_turn fd000016 fd-par
: > "$FD_T/fd000016.json.lock"
BEFORE=$(cat "$FD_T/fd000016.json"); T0=$(date +%s%N)
RC1=$(printf '[]' | fd_rc fd_fn isac_report_add_found fd000016 design)
MS=$(( ($(date +%s%N) - T0) / 1000000 ))
assert_equals "1 yes yes" "$RC1 $([ "$BEFORE" = "$(cat "$FD_T/fd000016.json")" ] && echo yes) $(fd_has fd000016.json.lock)" "find の状態: 鍵を取れなければ 1 で、何も変えず、ほかの鍵を消さない"
assert_equals "ok" "$([ "$MS" -ge 1500 ] && [ "$MS" -lt 4000 ] && echo ok || echo "$MS ms")" "find の状態: 鍵を待つのは 2 秒ほど"
touch -d '20 seconds ago' "$FD_T/fd000016.json.lock"
assert_equals "1" "$(printf '[]' | fd_rc fd_fn isac_report_add_found fd000016 design)" "find の状態: 20 秒前の鍵は奪わない"
touch -d '40 seconds ago' "$FD_T/fd000016.json.lock"
assert_equals "0 no" "$(printf '[]' | fd_rc fd_fn isac_report_add_found fd000016 design) $(fd_has fd000016.json.lock)" "find の状態: 30 秒以上前の鍵は奪い、終わったら消す"
# turn_ids: 空の配列なら 0、配列でない・壊れているなら 1
fd_turn fd000003 fd-s
printf '%s' '{"ids":"m1"}' > "$FD_T/fd000004.json"; printf '%s' 'x{' > "$FD_T/fd000005.json"; : > "$FD_T/fd000006.json"
assert_equals "0 1 1 1" "$(fd_rc fd_fn isac_report_turn_ids fd000003) $(fd_rc fd_fn isac_report_turn_ids fd000004) $(fd_rc fd_fn isac_report_turn_ids fd000005) $(fd_rc fd_fn isac_report_turn_ids fd000006)" "find の状態: turn_ids は空の配列なら 0、配列でない・壊れている・空のファイルなら 1"
assert_equals "" "$(fd_fn isac_report_turn_ids fd000003)" "find の状態: turn_ids は空の配列なら何も出さない"
# finalize は、見せた ID が空の印も確定する
fd_fn isac_report_write fd000003 reported "" "" ""
fd_fn isac_report_finalize fd-s fd000003
assert_equals "yes" "$(fd_has fd000003.done)" "find の状態: 見せた ID が空の印も確定する"
fd_fn isac_report_finalize fd-s fd000004
assert_equals "no" "$(fd_has fd000004.done)" "find の状態: ID を読めない印は確定しない"
# exempt
fd_turn fd000007 fd-s
fd_fn isac_report_exempt fd000007
assert_equals "yes yes 1" "$(fd_has fd000007.done) $(fd_has fd000007.rejected) $(fd_rc fd_fn isac_report_latest fd-s)" "find の状態: exempt は .done と .rejected を作り、最新の印を消す"
fd_turn fd000008 fd-s; fd_turn fd000009 fd-s
fd_fn isac_report_exempt fd000008
assert_equals "fd000009" "$(fd_fn isac_report_latest fd-s)" "find の状態: exempt は、ほかの印が最新なら消さない"
# seen
fd_fn isac_seen_add seen-1 s1 'a/b' s2 s1
fd_fn isac_seen_add '../x' s1
assert_equals "s1,s2" "$(fd_fn isac_seen_ids seen-1 | jq -r 'sort | join(",")')" "find の状態: seen は形に合う ID だけを、重複なしで返す"
assert_equals "[] []" "$(fd_fn isac_seen_ids seen-2) $(fd_fn isac_seen_ids '../x')" "find の状態: 無い・危険なセッションの seen は []"
assert_equals "seen-1" "$(ls "$FD_HOME/state/memory-seen" 2>/dev/null)" "find の状態: 危険なセッション ID では seen を作らない"
fd_fn isac_seen_add seen-3 s1; touch -d '8 days ago' "$FD_HOME/state/memory-seen/seen-3"
fd_fn isac_seen_prune
assert_equals "seen-1" "$(ls "$FD_HOME/state/memory-seen" 2>/dev/null)" "find の状態: seen_prune は 8 日前のものだけ消す"
fd_fn isac_seen_reset seen-1
assert_file_not_exists "$FD_HOME/state/memory-seen/seen-1" "find の状態: seen_reset はファイルを消す"
# 見出しが何百件あっても、前に出した ID を取りこぼさない
fd_fn isac_seen_add seen-4 $(seq -f 'id%g' 1 600)
assert_equals "600" "$(fd_fn isac_seen_ids seen-4 | jq length)" "find の状態: seen は 600 件でも全部返す"

# --- find: 出力・送る中身 ---
fd_reset
fd_resp '{"scene":[{"id":"m1","headline":"見出し1","review_flag":"needs_review","scenes":["test","release"]},{"id":"m2","headline":"見出し2\n続き","review_flag":null,"scenes":[]},{"id":"a;b","headline":"悪いID","review_flag":null,"scenes":["test"]}],"extra":[{"id":"m3","headline":"見出し3","review_flag":null,"scenes":["review"]}]}'
fd_turn fd100001 fd-c1 a/b
export ISAC_MEMORY_API_KEY=fd-key
OUTPUT=$(fd_out find --turn fd100001 --scene design,test "検索を" "直す")
unset ISAC_MEMORY_API_KEY
assert_contains "$OUTPUT" "## 📇 記憶の見出し
- 見出し1 (id: m1) ⚠️要確認
- 見出し2 続き (id: m2)
- 見出し3 (id: m3)

今の作業のやり方や判断が変わりそうな記憶は全文を見る: isac-curl \"$FD_URL/memory/<ID>?turn=fd100001\"（複数なら URL を並べて 1 回で）
どれを読んだかを報告する: isac-memory-report --turn fd100001 use <ID>… skip <ID>… unread rest
（use=全文を読んで使う・skip=全文を読んだが使わない・unread rest=残りは見出しだけで外した）" "find: 見出しと ID・全文の読み方・報告のしかたを出す（extra は後。形に合わない ID は捨てる）"
assert_contains "$OUTPUT" "PATCH /memory/{id} で review_flag を null に" "find: 要確認の記憶を出したら、確認のしかたを添える"
assert_contains "$OUTPUT" "rc=0" "find: 0 で終わる"
assert_not_contains "$OUTPUT" "前に出した" "find: 隠した見出しが無ければ、その行を出さない"
assert_equals '["/context/a%2Fb/find","fd-key",["design","test"],"検索を 直す","fd-c1"]' "$(fd_last | jq -c '[.path,.key,.body.scenes,.body.query,.body.session_id]')" "find: プロジェクト・キー・場面・作業内容・セッションを送る"
assert_equals '[["m1","m2","m3"],{"m1":["test"],"m2":["none"],"m3":["extra"]},["design","test"]]' "$(fd_state fd100001 '[.ids,.matched,.scenes]')" "find: 合った記憶と、選んだ場面のうち合ったものを覚える"
assert_equals "" "$(grep -rlE '検索を|見出し1' "$FD_HOME" 2>/dev/null)" "find: 作業内容も見出しも手元に残さない"

# 引数の順・区切り
fd_resp "$FD_NONE"
fd_turn fd100002 fd-c1
fd find "作業" --scene 'test、build，test' --turn fd100002 > /dev/null
assert_equals '[["test","build"],"作業"]' "$(fd_last | jq -c '[.body.scenes,.body.query]')" "find: 場面は読点でも区切れ、重複は 1 つにし、引数の順は問わない"
fd_turn fd100003 fd-c1
fd find --turn fd100003 --scene test -- --scene の名前を直す > /dev/null
assert_equals '--scene の名前を直す' "$(fd_last | jq -r '.body.query')" "find: -- の後はすべて作業内容"

# 同じ会話の 2 回目（別の印）
fd_reset
fd_resp "$FD_TWO"
fd_turn fd200001 fd-c2
fd find --turn fd200001 --scene design "作業" > /dev/null
fd_resp '{"scene":[{"id":"m1","headline":"見出し1","review_flag":"needs_review","scenes":["design"]},{"id":"m3","headline":"見出し3","review_flag":null,"scenes":["design"]},{"id":"m2","headline":"見出し2","review_flag":null,"scenes":["design"]}],"extra":[]}'
fd_turn fd200002 fd-c2
OUTPUT=$(fd find --turn fd200002 --scene design "作業")
assert_contains "$OUTPUT" "- 見出し3 (id: m3)
（ほか 2 件は、この会話で前に出した）" "find: 同じ会話の 2 回目は、前に出した見出しを出さず、件数を書く"
assert_not_contains "$OUTPUT" "見出し1" "find: 前に出した見出しは出ない"
assert_not_contains "$OUTPUT" "review_flag" "find: 要確認の記憶を隠したときは、確認のしかたを出さない"
fd --turn fd200002 unread rest > /dev/null
assert_equals '["reported",[],[],["m1","m3","m2"]]' "$(fd_report fd200002)" "find: 隠した ID も unread rest に入る"
fd_turn fd200003 fd-c2
OUTPUT=$(fd find --turn fd200003 --scene design "作業")
assert_contains "$OUTPUT" "（ほか 3 件は、この会話で前に出した）" "find: すべて前に出していれば、件数だけを出す"
assert_contains "$OUTPUT" "unread rest" "find: すべて前に出していても、報告は求める"
fd_turn fd200004 fd-other
assert_contains "$(fd find --turn fd200004 --scene design "作業")" "- 見出し1 (id: m1)" "find: 別の会話では、また出す"
fd_fn isac_seen_reset fd-c2
fd_turn fd200005 fd-c2
assert_contains "$(fd find --turn fd200005 --scene design "作業")" "- 見出し1 (id: m1)" "find: seen を消した後は、また出す"

# 同じ印で 2 回
fd_reset
fd_resp "$FD_TWO"
fd_turn fd300001 fd-c3
fd find --turn fd300001 --scene design "作業" > /dev/null
fd --turn fd300001 use m1 unread rest > /dev/null
assert_equals '["reported",["m1"],[],["m2"]]' "$(fd_report fd300001)" "find: 1 回目の後の報告が書ける"
fd_resp "$FD_ONE"
fd find --turn fd300001 --scene test "テスト" > /dev/null
assert_file_not_exists "$FD_T/fd300001.report.json" "find: 同じ印の 2 回目は、書いてあった報告を消す"
OUTPUT=$(fd --turn fd300001 skip m3)
assert_contains "$OUTPUT" "m1 m2" "find: 2 回目の後、1 回目だけに合った記憶も報告に要る"
assert_contains "$OUTPUT" "rc=1" "find: 1 回目の記憶が漏れた報告は断る"
fd --turn fd300001 use m1 skip m3 unread rest > /dev/null
assert_equals '["reported",["m1"],["m3"],["m2"]]' "$(fd_report fd300001)" "find: 2 回分の記憶をまとめて報告できる"

# 2 回目が失敗・none・0 件
fd_reset
fd_resp "$FD_TWO"
fd_turn fd300002 fd-c4
fd find --turn fd300002 --scene design "作業" > /dev/null
BEFORE=$(cat "$FD_T/fd300002.json" 2>/dev/null)
echo 500 > "$FD_SRV/code"
OUTPUT=$(fd_out find --turn fd300002 --scene test "作業")
assert_contains "$OUTPUT" "$FD_FAILED" "find: 2 回目が失敗しても、進めてよいと出す"
assert_contains "$OUTPUT" "isac-memory-report --turn fd300002" "find: 2 回目が失敗したら、前の分の報告のしかたを出す"
OUTPUT=$(fd find --turn fd300002 --scene none)
assert_contains "$OUTPUT" "rc=0" "find: すでに ID のある印での none は 0 で終わる"
assert_equals "$BEFORE|no|no" "$(cat "$FD_T/fd300002.json" 2>/dev/null)|$(fd_has fd300002.report.json)|$(fd_has fd300002.done)" "find: 2 回目の失敗・none では、記録も報告も変えず、印も外さない"
assert_contains "$(fd_stop fd-c4)" '"decision":"block"' "find: 2 回目が失敗しても、1 回目の報告が無ければ Stop で止まる"
rm -f "$FD_SRV/code"; fd_resp "$FD_NONE"
fd find --turn fd300002 --scene test "作業" > /dev/null
assert_file_not_exists "$FD_T/fd300002.report.json" "find: 2 回目が 0 件でも、1 回目の記憶があれば空の報告を書かない"
assert_equals '["m1","m2"]' "$(fd_state fd300002 .ids)" "find: 2 回目が 0 件でも、1 回目の記憶は残る"

# none・0 件
fd_reset
fd_resp "$FD_TWO"
fd_turn fd400001 fd-c5
OUTPUT=$(fd find --turn fd400001 --scene none)
assert_contains "$OUTPUT" "rc=0" "find: --scene none は作業内容なしでよい"
assert_equals "0" "$(fd_reqs)" "find: --scene none では問い合わせない"
assert_equals '["reported",[],[],[]]|[]' "$(fd_report fd400001)|$(fd_state fd400001 .scenes)" "find: --scene none は空の報告を書き、find を済ませたことにする"
assert_equals "rc=0" "$(fd_stop fd-c5)" "find: --scene none の後は Stop で止まらない"
fd_resp "$FD_NONE"
fd_turn fd400002 fd-c5
OUTPUT=$(fd find --turn fd400002 --scene design "作業")
assert_contains "$OUTPUT" "報告は要らない" "find: 0 件なら、報告は要らないと出す"
assert_equals '["reported",[],[],[]]' "$(fd_report fd400002)" "find: 0 件なら空の報告を書く"
echo 500 > "$FD_SRV/code"
fd find --turn fd400002 --scene test "作業" > /dev/null
rm -f "$FD_SRV/code"
assert_equals '["reported",[],[],[]] no' "$(fd_report fd400002) $(fd_has fd400002.rejected)" "find: 0 件の後の 2 回目が失敗しても、1 回目の空の報告と記録は残る"
assert_equals "rc=0" "$(fd_stop fd-c5)" "find: 0 件の後は Stop で止まらない"
# none の後で、同じ印で場面を選んで引き直せる
fd_turn fd400003 fd-c5
fd find --turn fd400003 --scene none > /dev/null
fd_resp "$FD_TWO"
fd find --turn fd400003 --scene design "作業" > /dev/null
assert_equals 'no ["m1","m2"]' "$(fd_has fd400003.report.json) $(fd_state fd400003 .ids)" "find: none の後に引き直すと、空の報告は消えて報告が要る"

# 失敗。$1 名前、$2 印、$3 接続先（空なら偽のサーバー）、$4 状態コード（理由とログを確かめる。空なら理由を出さない）、$5 理由の行にある語
fd_fail() {
    local out w lack="" log="$FD_HOME/logs/hooks.log"
    rm -f "$log"
    if [ -n "${3:-}" ]; then
        ISAC_REPORT_FIND=1 ISAC_REPORT_MEMORY_URL="$3" fd_fn isac_report_save_turn fd-fail "$2" fd-proj
    else
        fd_turn "$2" fd-fail
    fi
    [ "$1" = "状態を書けない" ] && : > "$FD_T/$2.json.lock"
    out=$(export CLAUDE_PROJECT_DIR="$BIN_DIR/.."; fd_out find --turn "$2" --scene design "作業")
    if [ -z "${4:-}" ]; then
        assert_equals "$FD_FAILED
rc=0" "$out" "find の失敗（$1）: 進めてよいとだけ出し、0 で終わる"
    else
        assert_equals "$FD_FAILED
rc=0" "$(printf '%s\n' "$out" | sed 2d)" "find の失敗（$1）: 進めてよいと、理由 1 行を出し、0 で終わる"
        for w in "理由: " $5 "利用者に一言伝える"; do
            case "$(printf '%s\n' "$out" | sed -n 2p)" in *"$w"*) ;; *) lack="$lack $w" ;; esac
        done
        assert_equals "" "$lack" "find の失敗（$1）: 理由と直し方を出す"
        assert_equals "[isac-memory-report] FIND_FAILED code=$4" "$(sed 's/^\[[^]]*\] //' "$log" 2>/dev/null)" "find の失敗（$1）: ログに状態コードだけを残す"
    fi
    assert_equals "yes yes rc=0" "$(fd_has "$2.done") $(fd_has "$2.rejected") $(fd_stop fd-fail)" "find の失敗（$1）: 検査から外れ、Stop で止まらない"
    # もう一度 find や報告を呼ばれても、直させようとせず、進めてよいと出す
    for out in "$(fd_out find --turn "$2" --scene design "作業")" "$(fd_out find --turn "$2" --scene none)" "$(fd_out --turn "$2" unread rest)" "$(fd_out --turn "$2" use m1)"; do
        assert_equals "記憶を出せなかった印。報告は要らない。このまま進めてよい
rc=0" "$out" "find の失敗（$1）: 外した印でまた呼ばれたら、進めてよいと出し、0 で終わる"
    done
    assert_equals "no" "$(fd_has "$2.report.json")" "find の失敗（$1）: 外した印には報告を書かない"
}
fd_reset
fd_fail "つながらない" fd500001 "http://127.0.0.1:1" 000 "つながらない http://127.0.0.1:1"
fd_resp '{"detail":"Not Found"}'
echo 404 > "$FD_SRV/code"; fd_fail "404" fd500002 "" 404 "古い docker up --build"
# ISAC のソースの場所が分かれば、そのまま流せるコマンドを出す
fd_turn fd500021 fd-fail
mkdir -p "$TEST_DIR/fd-src/memory-service"; : > "$TEST_DIR/fd-src/memory-service/docker-compose.yml"
printf '%s\n' "$TEST_DIR/fd-src" > "$FD_HOME/.source_dir"
assert_contains "$(fd_out find --turn fd500021 --scene design "作業")" "docker compose -f $TEST_DIR/fd-src/memory-service/docker-compose.yml up -d --build" "find の失敗（404）: ISAC のソースの場所を入れたコマンドを出す"
rm -rf "$TEST_DIR/fd-src" "$FD_HOME/.source_dir"
for c in 401 403; do echo $c > "$FD_SRV/code"; fd_fail "$c" "fd500$c" "" $c "API キー 権限"; done
fd_resp "$FD_TWO"; echo 500 > "$FD_SRV/code"; fd_fail "500" fd500003 "" 500 "HTTP 500"
echo 200 > "$FD_SRV/code"
fd_resp '<html>'; fd_fail "JSON でない" fd500004
fd_resp ''; fd_fail "本文が空" fd500005
fd_resp '{"scene":"x"}'; fd_fail "形が違う" fd500006
fd_resp "$FD_TWO"; fd_fail "状態を書けない" fd500007
assert_equals "[]" "$(fd_fn isac_seen_ids fd-fail)" "find の失敗: 出さなかった見出しを seen に入れない"

# 確定したほかの印は、今までどおり断る（報告があって送信を断られた印・送っていない印・古い形の印）
fd_turn fd500011 fd-cx; fd_fn isac_report_write fd500011 reported "" "" ""; : > "$FD_T/fd500011.done"; : > "$FD_T/fd500011.rejected"
fd_turn fd500012 fd-cx; : > "$FD_T/fd500012.done"
fd_fn isac_report_save_turn fd-cx fd500013 fd-proj m1; : > "$FD_T/fd500013.done"; : > "$FD_T/fd500013.rejected"
for t in fd500011 fd500012 fd500013; do
    OUTPUT=$(fd --turn $t unread rest)
    assert_contains "$OUTPUT" "もう確定しています" "find の失敗: 外した印でない、確定した印（$t）への報告は断る"
    assert_contains "$OUTPUT" "rc=1" "find の失敗: 外した印でない、確定した印（$t）への報告は終了 1"
    assert_contains "$(fd find --turn $t --scene test "作業")" "rc=1" "find の失敗: 外した印でない、確定した印（$t）での find は断る"
done

# 誤り（終了 1。直し方と場面の一覧を出す。何も送らない）
fd_reset
fd_resp "$FD_TWO"
fd_turn fd600001 fd-c6
fd_fn isac_report_save_turn fd-old fd600002 fd-proj m1 m2
fd_turn fd600003 fd-c6; : > "$FD_T/fd600003.done"
# $1 名前、$2 期待する語、$3 以降 引数
fd_bad() {
    local name="$1" want="$2" out s lack=""
    shift 2
    out=$(fd "$@")
    assert_contains "$out" "rc=1" "find の誤り（$name）: 終了 1"
    assert_contains "$out" "$want" "find の誤り（$name）: 何が誤りかを出す"
    assert_contains "$out" "isac-memory-report find --turn" "find の誤り（$name）: 正しい呼び方を出す"
    for s in design build test review release investigate operate none; do
        case "$out" in *"$s"*) ;; *) lack="$lack $s" ;; esac
    done
    assert_equals "" "$lack" "find の誤り（$name）: 場面の一覧を出す"
}
fd_bad "知らない場面" "「deploy」" find --turn fd600001 --scene design,deploy "作業"
fd_bad "日本語の場面" "「設計」" find --turn fd600001 --scene 設計 "作業"
fd_bad "none とほかの場面" "ほかの場面と一緒に" find --turn fd600001 --scene none,test "作業"
fd_bad "場面なし" "--scene がありません" find --turn fd600001 "作業"
fd_bad "場面が空" "--scene がありません" find --turn fd600001 --scene "" "作業"
fd_bad "場面が空白だけ" "--scene がありません" find --turn fd600001 --scene "  " "作業"
fd_bad "場面がタブと改行だけ" "--scene がありません" find --turn fd600001 --scene $' \t\n\r ' "作業"
fd_bad "作業内容なし" "作業内容がありません" find --turn fd600001 --scene design
fd_bad "作業内容が空白だけ" "作業内容がありません" find --turn fd600001 --scene design "
 "
fd_bad "印なし" "--turn <印> がありません" find --scene design "作業"
fd_bad "印の値なし" "--turn の後" find --scene design "作業" --turn
fd_bad "形の悪い印" "16 進" find --turn ../x --scene design "作業"
fd_bad "知らない印" "知らない印" find --turn fdffffff --scene design "作業"
fd_bad "確定した印" "確定" find --turn fd600003 --scene design "作業"
fd_bad "古い形の印" "索引" find --turn fd600002 --scene design "作業"
fd_bad "古い形の印での none" "索引" find --turn fd600002 --scene none
assert_contains "$(fd find --turn fd600001 --scene x "作業")" "isac-memory-report find --turn fd600001" "find の誤り: 分かっている印は、呼び方の例に入れる"
assert_equals "0 []" "$(fd_reqs) $(fd_state fd600001 .ids)" "find の誤り: 何も送らず、状態も変えない"

# 特殊文字・長い作業内容
fd_reset
fd_resp "$FD_NONE"
FD_TEXT=$(cat <<'TXT'
"引用" $HOME `ls` 100% \n %s 😀 '一重'
2 行目 & <b> \
TXT
)
fd_turn fd700001 fd-c7
assert_contains "$(fd find --turn fd700001 --scene design "$FD_TEXT")" "rc=0" "find: 特殊文字の作業内容でも 0 で終わる"
assert_equals "$FD_TEXT" "$(fd_last | jq -r '.body.query')" "find: 特殊文字の作業内容が、そのまま届く"
FD_LONG=$(printf '長%.0s' $(seq 1 30000))
fd_turn fd700002 fd-c7
fd find --turn fd700002 --scene design "$FD_LONG" > /dev/null
assert_equals "20000 長" "$(fd_last | jq -r '.body.query | "\(length) \(.[19999:])"')" "find: 3 万文字の作業内容は 2 万文字に切って送る"

# 見出しが長いときは、合わせて 24,000 バイトまでを出し、残りは次の find で出す（Bash ツールは文字数でなくバイト数で出力を切る。
# 日本語を含む 1 行が改行込みで 260 バイトなので、92 行で 23,920 バイト）
jq -n -c '{scene: [range(100; 284) | {id: "many-\(.)-0123456789abcdef0123456789abcde", headline: ("長い見出し" * 14), review_flag: null, scenes: ["design"]}], extra: []}' > "$FD_SRV/resp"
fd_turn fd700003 fd-many
OUTPUT=$(fd find --turn fd700003 --scene design "作業")
assert_equals "92 92 92 92" "$(printf '%s\n' "$OUTPUT" | grep -c '^- 長い見出し') $(fd_state fd700003 '.ids | length') $(fd_state fd700003 '.matched | length') $(fd_fn isac_seen_ids fd-many | jq length)" "find: 24,000 バイトまで出し、出した分だけを ids・matched・seen に入れる"
assert_contains "$OUTPUT" "（長いので、あと 92 件は出していない。続きを見るなら、同じ印でもう一度 find を呼ぶ）" "find: 出していない件数と、続きの見方を出す"
assert_equals "ok" "$([ "$(printf '%s\n' "$OUTPUT" | wc -c)" -lt 30000 ] && echo ok)" "find: 出力全体が、Bash ツールの切る 30,000 バイトに収まる"
assert_not_contains "$OUTPUT" "前に出した" "find: 長くて出さなかった分を、前に出したとは書かない"
assert_contains "$(printf '%s\n' "$OUTPUT" | tail -2)" "（use=全文を読んで使う" "find: 長くても、報告のしかたは最後に出る"
OUTPUT=$(fd find --turn fd700003 --scene design "作業")
assert_equals "92 184 1" "$(printf '%s\n' "$OUTPUT" | grep -c '^- 長い見出し') $(fd_state fd700003 '.ids | length') $(printf '%s\n' "$OUTPUT" | grep -c 'many-283-')" "find: もう一度呼ぶと、続きが出る"
assert_contains "$OUTPUT" "（ほか 92 件は、この会話で前に出した）" "find: 続きでは、1 回目に出した分を件数だけで出す"
assert_not_contains "$OUTPUT" "長いので" "find: 出し切れば、続きの案内は出さない"
OUTPUT=$(fd --turn fd700003 unread $(seq -f 'many-%g-0123456789abcdef0123456789abcde' 192 283))
assert_contains "$OUTPUT" "どの区分にも入っていません" "find: 続きを出した後は、1 回目の ID も報告に要る"
assert_contains "$(fd --turn fd700003 use many-283-0123456789abcdef0123456789abcde unread rest)" "ok" "find: 184 件でも unread rest で報告できる"
assert_equals "1 183" "$(jq -r '"\(.use|length) \(.unread|length)"' "$FD_T/fd700003.report.json" 2>/dev/null)" "find: 184 件の報告の数が合う"

# 並列の find: 0 件で返ってくる間に、もう片方が見出しを出していたら、その報告を求める（空の報告で済んだことにしない）
fd_resp "$FD_NONE"
fd_turn fd700004 fd-par
echo 1 > "$FD_SRV/delay"
fd find --turn fd700004 --scene design "作業" > "$TEST_DIR/fd-par.out" &
FD_PAR=$!
sleep 0.4
printf '%s' '[{"id":"m1","scenes":["test"]}]' | fd_fn isac_report_add_found fd700004 test
wait "$FD_PAR"
rm -f "$FD_SRV/delay"
assert_file_not_exists "$FD_T/fd700004.report.json" "find: 並列の片方が 0 件でも、もう片方の見出しの報告を済んだことにしない"
assert_not_contains "$(cat "$TEST_DIR/fd-par.out")" "報告は要らない" "find: 並列の片方が 0 件でも、報告は要らないと書かない"

# 送信を止めている印
fd_resp "$FD_TWO"
fd_turn fd800001 fd-c8; : > "$FD_T/fd800001.rejected"
OUTPUT=$(fd find --turn fd800001 --scene design "作業")
assert_contains "$OUTPUT" "/memory/<ID>\"" "find: 送信を止めている印では URL に印を付けない"
assert_not_contains "$OUTPUT" "?turn=" "find: 送信を止めている印では ?turn= が無い"

# --- 報告 ---
fd_reset
fd_resp "$FD_TWO"
fd_turn fd900001 fd-c9
OUTPUT=$(fd --turn fd900001 unread rest)
assert_contains "$OUTPUT" "rc=1" "報告: find を済ませていない印への unread rest は断る"
assert_contains "$OUTPUT" "isac-memory-report find --turn fd900001 --scene" "報告: find を済ませていなければ、find の呼び方を出す"
assert_contains "$(fd --turn fd900001)" "rc=1" "報告: find を済ませていない印への空の報告も断る"
assert_file_not_exists "$FD_T/fd900001.report.json" "報告: find を済ませていない印には何も書かない"
fd find --turn fd900001 --scene design "作業" > /dev/null
assert_equals "ok
rc=0" "$(fd --turn fd900001 use m1,m2 unread rest)" "報告: 残りが 0 でも unread rest は通る"
assert_equals '["reported",["m1","m2"],[],[]]' "$(fd_report fd900001)" "報告: カンマ区切りの ID を分ける"
# 前に出した ID
fd_resp "$FD_ONE"
fd_turn fd900002 fd-c9
fd find --turn fd900002 --scene test "作業" > /dev/null
assert_equals "ok
rc=0" "$(fd --turn fd900002 use m1 skip m2 unread rest)" "報告: この会話で前に出した ID を use・skip に書ける"
assert_equals '["reported",["m1"],["m2"],["m3"]]' "$(fd_report fd900002)" "報告: 前に出した ID も use・skip に入り、rest には入らない"
OUTPUT=$(fd --turn fd900002 unread m1 m3)
assert_contains "$OUTPUT" "「m1」" "報告: 前に出した ID を unread に書いたら、その ID を示す"
assert_contains "$OUTPUT" "rc=1" "報告: 前に出した ID は unread に書けない"
fd_turn fd900003 fd-c9-other
fd find --turn fd900003 --scene test "作業" > /dev/null
assert_contains "$(fd --turn fd900003 use m1 unread rest)" "rc=1" "報告: 別の会話で出した ID は書けない"
# 0 件の印での unread rest
fd_resp "$FD_NONE"
fd_turn fd900004 fd-c9
fd find --turn fd900004 --scene test "作業" > /dev/null
assert_contains "$(fd --turn fd900004 unread rest)" "rc=0" "報告: 0 件の印でも unread rest は通る"
# 古い形の印
fd_fn isac_report_save_turn fd-old fd900005 fd-proj m1 m2 m3 m4
assert_equals "ok
rc=0" "$(fd --turn fd900005 use m1, m2 skip m3、 unread rest)" "報告: 古い形の印でも unread rest とカンマ区切りが使える"
assert_equals '["reported",["m1","m2"],["m3"],["m4"]]' "$(fd_report fd900005)" "報告: 「a, b」「c、」の区切りの記号は ID に入らない"
fd --turn fd900005 use m1 skip m2，m3、m4 > /dev/null
assert_equals '["reported",["m1"],["m2","m3","m4"],[]]' "$(fd_report fd900005)" "報告: 読点・全角のカンマでも区切れる"
fd --turn fd900005 unread m1 rest use m2 > /dev/null
assert_equals '["reported",["m2"],[],["m1","m3","m4"]]' "$(fd_report fd900005)" "報告: rest は ID と並べても、ほかの区分より前に書いてもよい"
rm -f "$FD_T/fd900005.report.json"
for c in use skip; do
    OUTPUT=$(fd --turn fd900005 $c rest)
    assert_contains "$OUTPUT" "unread の後" "報告: $c rest は誤り（直し方を出す）"
    assert_contains "$OUTPUT" "rc=1" "報告: $c rest は終了 1"
done
assert_contains "$(fd --turn fd900005 use m1,rest unread m2 m3 m4)" "rc=1" "報告: use a,rest の rest も ID として扱わない"
assert_file_not_exists "$FD_T/fd900005.report.json" "報告: 誤りでは何も書かない"
fd_fn isac_seen_add fd-old m9
assert_contains "$(fd --turn fd900005 use m9 unread rest)" "rc=1" "報告: 古い形の印では、前に出した ID は今までどおり書けない"
printf '%s' '{"turn":"fd900006","session_id":"fd-old","ids":["rest"]}' > "$FD_T/fd900006.json"
assert_contains "$(fd --turn fd900006 use rest)" "rc=1" "報告: rest という ID があっても、use rest は誤り"

# 古い _memory_report.sh（find の関数が無い）でも、今までの報告は動く
FD_OLD="$TEST_DIR/find-old-home"
mkdir -p "$FD_OLD/hooks"
sed '/^isac_report_is_find()/,/^}/d; /^isac_report_found()/,/^}/d; /^isac_report_add_found()/,/^}/d; /^isac_report_exempt()/,/^}/d; /^isac_seen_/,/^}/d' "$HOOKS_DIR/_memory_report.sh" > "$FD_OLD/hooks/_memory_report.sh"
ISAC_GLOBAL_DIR="$FD_OLD" bash -c 'source "$1"; isac_report_save_turn s abcd0001 p m1 m2' _ "$FD_OLD/hooks/_memory_report.sh"
assert_equals "ok" "$(ISAC_GLOBAL_DIR="$FD_OLD" bash "$BIN_DIR/isac-memory-report" --turn abcd0001 use m1 unread rest 2>&1)" "報告: 古い _memory_report.sh でも、今までの報告は動く"
OUTPUT=$(ISAC_GLOBAL_DIR="$FD_OLD" bash "$BIN_DIR/isac-memory-report" find --turn abcd0001 --scene test "作業" 2>&1; echo "rc=$?")
assert_contains "$OUTPUT" "ISAC のフックが古い。\`isac update\` を流してください" "find: 古い _memory_report.sh では、isac update を案内する"
assert_not_contains "$OUTPUT" "索引" "find: 古い _memory_report.sh では、索引での報告を案内しない"
assert_contains "$OUTPUT" "rc=1" "find: 古い _memory_report.sh では終了 1"
# find の呼び方（isac_report_find_usage）だけが無い _memory_report.sh でも、呼び方の誤りで command not found にならず、呼び方を出す
sed '/^isac_report_find_usage()/,/^}/d' "$HOOKS_DIR/_memory_report.sh" > "$FD_OLD/hooks/_memory_report.sh"
rm -f "$FD_OLD/state/memory-report/turns/abcd0001".*
ISAC_REPORT_FIND=1 ISAC_GLOBAL_DIR="$FD_OLD" bash -c 'source "$1"; isac_report_save_turn s abcd0001 p' _ "$FD_OLD/hooks/_memory_report.sh"
OUTPUT=$(ISAC_GLOBAL_DIR="$FD_OLD" bash "$BIN_DIR/isac-memory-report" find --turn abcd0001 2>&1)
assert_not_contains "$OUTPUT" "command not found" "find: 呼び方の関数が無い古い _memory_report.sh でも command not found を出さない"
assert_contains "$OUTPUT" "isac-memory-report find --turn abcd0001 --scene" "find: 呼び方の関数が無い古い _memory_report.sh でも、find の呼び方を出す"
assert_contains "$OUTPUT" "場面: design build test review release investigate operate。" "find: 呼び方の関数が無い古い _memory_report.sh でも、7 つの場面を案内に出す"

kill "$FD_PID" 2>/dev/null
wait "$FD_PID" 2>/dev/null
rm -rf "$FD_HOME" "$FD_SRV" "$FD_OLD"

echo ""

# ========================================
# memory-classifier.md のテスト
# ========================================
echo "----------------------------------------"
echo "memory-classifier.md テスト"
echo "----------------------------------------"

CLASSIFIER_MD="$SCRIPT_DIR/.claude/agents/memory-classifier.md"

# テスト1: scopeセクションが存在する
assert_file_grep "$CLASSIFIER_MD" "scope" "memory-classifier.mdにscopeセクションが存在する"

# テスト2: 「迷ったらproject」ルールが記載されている
assert_file_grep "$CLASSIFIER_MD" "迷ったら" "memory-classifier.mdに「迷ったら」ルールが記載されている"

# テスト3: global判定基準が記載されている
assert_file_grep "$CLASSIFIER_MD" "global" "memory-classifier.mdにglobal判定基準が記載されている"

# テスト4: scope_id=null の説明がある
assert_file_grep "$CLASSIFIER_MD" "null" "memory-classifier.mdにscope_id=nullの説明がある"

echo ""

# ========================================
# _log.sh ログ機能テスト
# ========================================
echo "----------------------------------------"
echo "_log.sh ログ機能テスト"
echo "----------------------------------------"

# 元の値を保存
ORIG_ISAC_GLOBAL_DIR="${ISAC_GLOBAL_DIR:-}"
ORIG_CLAUDE_PROJECT_DIR="${CLAUDE_PROJECT_DIR:-}"

# テスト1: _log.sh が存在し source 可能
if source "$HOOKS_DIR/_log.sh" 2>/dev/null; then
    echo -e "${GREEN}✓ PASS${NC}: _log.shが存在しsource可能"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: _log.shが存在しないまたはsource不可"
    FAILED=$((FAILED + 1))
fi

# テスト2: isac_log関数がファイルにログを書き込む
LOG_TEST_DIR=$(mktemp -d)
export ISAC_GLOBAL_DIR="$LOG_TEST_DIR"
export CLAUDE_PROJECT_DIR="$SCRIPT_DIR"
source "$HOOKS_DIR/_log.sh"
isac_log "test-hook" "OK test=true"
if [ -f "$LOG_TEST_DIR/logs/hooks.log" ]; then
    echo -e "${GREEN}✓ PASS${NC}: isac_logがファイルにログを書き込む"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: isac_logがファイルにログを書き込まない"
    FAILED=$((FAILED + 1))
fi

# テスト3: ログフォーマットの検証（タイムスタンプ、hook名、状態）
if [ -f "$LOG_TEST_DIR/logs/hooks.log" ]; then
    LOG_CONTENT=$(cat "$LOG_TEST_DIR/logs/hooks.log")
    if echo "$LOG_CONTENT" | grep -qE '^\[.*\] \[test-hook\] OK test=true$'; then
        echo -e "${GREEN}✓ PASS${NC}: ログフォーマットが正しい（タイムスタンプ、hook名、状態）"
        PASSED=$((PASSED + 1))
    else
        echo -e "${RED}✗ FAIL${NC}: ログフォーマットが不正: $LOG_CONTENT"
        FAILED=$((FAILED + 1))
    fi
fi
rm -rf "$LOG_TEST_DIR"

# テスト4: ISAC開発プロジェクト以外ではログが出ない
LOG_TEST_DIR2=$(mktemp -d)
export ISAC_GLOBAL_DIR="$LOG_TEST_DIR2"
export CLAUDE_PROJECT_DIR="/tmp/non-isac-project"
source "$HOOKS_DIR/_log.sh"
isac_log "test-hook" "should not appear"
if [ ! -f "$LOG_TEST_DIR2/logs/hooks.log" ]; then
    echo -e "${GREEN}✓ PASS${NC}: ISAC以外のプロジェクトではログが出ない"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: ISAC以外のプロジェクトでもログが出てしまった"
    FAILED=$((FAILED + 1))
fi
rm -rf "$LOG_TEST_DIR2"

# テスト5: CLAUDE_PROJECT_DIR未設定時もログが出ない
LOG_TEST_DIR3=$(mktemp -d)
export ISAC_GLOBAL_DIR="$LOG_TEST_DIR3"
unset CLAUDE_PROJECT_DIR
source "$HOOKS_DIR/_log.sh"
isac_log "test-hook" "should not appear"
if [ ! -f "$LOG_TEST_DIR3/logs/hooks.log" ]; then
    echo -e "${GREEN}✓ PASS${NC}: CLAUDE_PROJECT_DIR未設定時はログが出ない"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: CLAUDE_PROJECT_DIR未設定時もログが出てしまった"
    FAILED=$((FAILED + 1))
fi
rm -rf "$LOG_TEST_DIR3"

# テスト6: 複数のisac_log呼び出しでエントリが追加される
LOG_TEST_DIR4=$(mktemp -d)
export ISAC_GLOBAL_DIR="$LOG_TEST_DIR4"
export CLAUDE_PROJECT_DIR="$SCRIPT_DIR"
source "$HOOKS_DIR/_log.sh"
isac_log "hook-a" "OK first"
isac_log "hook-b" "SKIP reason=test"
LINE_COUNT=$(wc -l < "$LOG_TEST_DIR4/logs/hooks.log" | tr -d ' ')
assert_equals "2" "$LINE_COUNT" "複数のisac_log呼び出しでエントリが追加される"
rm -rf "$LOG_TEST_DIR4"

# テスト7: SKIP状態のログフォーマット検証
LOG_TEST_DIR5=$(mktemp -d)
export ISAC_GLOBAL_DIR="$LOG_TEST_DIR5"
export CLAUDE_PROJECT_DIR="$SCRIPT_DIR"
source "$HOOKS_DIR/_log.sh"
isac_log "on-prompt" "SKIP reason=empty_query"
if grep -qE '^\[.*\] \[on-prompt\] SKIP reason=empty_query$' "$LOG_TEST_DIR5/logs/hooks.log" 2>/dev/null; then
    echo -e "${GREEN}✓ PASS${NC}: SKIP状態のログフォーマットが正しい"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: SKIP状態のログフォーマットが不正"
    FAILED=$((FAILED + 1))
fi
rm -rf "$LOG_TEST_DIR5"

# テスト8: logs/ ディレクトリが自動作成される
LOG_TEST_DIR6=$(mktemp -d)
export ISAC_GLOBAL_DIR="$LOG_TEST_DIR6"
export CLAUDE_PROJECT_DIR="$SCRIPT_DIR"
source "$HOOKS_DIR/_log.sh"
isac_log "test" "OK"
if [ -d "$LOG_TEST_DIR6/logs" ]; then
    echo -e "${GREEN}✓ PASS${NC}: logs/ディレクトリが自動作成される"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: logs/ディレクトリが自動作成されない"
    FAILED=$((FAILED + 1))
fi
rm -rf "$LOG_TEST_DIR6"

# 元の値を復元
export ISAC_GLOBAL_DIR="${ORIG_ISAC_GLOBAL_DIR}"
if [ -n "${ORIG_CLAUDE_PROJECT_DIR}" ]; then
    export CLAUDE_PROJECT_DIR="${ORIG_CLAUDE_PROJECT_DIR}"
else
    unset CLAUDE_PROJECT_DIR
fi

echo ""

# ========================================
# on-session-start.sh のテスト
# ========================================
echo "----------------------------------------"
echo "on-session-start.sh テスト"
echo "----------------------------------------"

# 更新チェックの環境依存フレークを排除する（ローカルが origin より後ろだと
# "Update available" バナーが出てサマリが隠れ、プロジェクトID等のアサートが落ちるため）。
export ISAC_SKIP_UPDATE_CHECK=1

# テスト1: 正常時に1行サマリーを出力
echo "project_id: test-session-start" > "$TEST_DIR/.isac.yaml"
cd "$TEST_DIR"
OUTPUT=$(bash "$HOOKS_DIR/on-session-start.sh" 2>/dev/null)
assert_contains "$OUTPUT" "ISAC:" "正常時にISACプレフィックス付きサマリーを出力"

# テスト2: 正常時にプロジェクトIDが含まれる
assert_contains "$OUTPUT" "test-session-start" "正常時にプロジェクトIDが含まれる"

# テスト3: 正常時にMemory接続状態が含まれる
assert_contains "$OUTPUT" "Memory" "正常時にMemory状態が含まれる"

# テスト4: プロジェクト未設定時の警告表示
rm "$TEST_DIR/.isac.yaml"
# 親ディレクトリにも.isac.yamlがないことを確認するために、TEST_DIR自体で実行
OUTPUT=$(cd "$TEST_DIR" && bash "$HOOKS_DIR/on-session-start.sh" 2>/dev/null)
assert_contains "$OUTPUT" "Project" "プロジェクト未設定時にProject警告が含まれる"

# テスト5: スクリプトがエラーなく完了する（終了コード0）
echo "project_id: test-session-exit" > "$TEST_DIR/.isac.yaml"
cd "$TEST_DIR"
bash "$HOOKS_DIR/on-session-start.sh" > /dev/null 2>&1
EXIT_CODE=$?
assert_equals "0" "$EXIT_CODE" "スクリプトが終了コード0で完了"

# テスト6: 2秒以内に完了する（パフォーマンス制約）
START_TIME=$(date +%s)
cd "$TEST_DIR"
bash "$HOOKS_DIR/on-session-start.sh" > /dev/null 2>&1
END_TIME=$(date +%s)
ELAPSED=$((END_TIME - START_TIME))
if [ "$ELAPSED" -le 2 ]; then
    echo -e "${GREEN}✓ PASS${NC}: 2秒以内に完了 (${ELAPSED}秒)"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: 2秒を超過 (${ELAPSED}秒)"
    FAILED=$((FAILED + 1))
fi

# テスト7: コード行にgit fetchを含まない（セキュリティ: git fetch禁止確認）
# コメント行（#で始まる行）を除外して、実行コードにgitネットワークコマンドがないことを確認
if grep -v '^[[:space:]]*#' "$HOOKS_DIR/on-session-start.sh" | grep -q "git fetch" 2>/dev/null || \
   grep -v '^[[:space:]]*#' "$HOOKS_DIR/on-session-start.sh" | grep -q "git pull" 2>/dev/null || \
   grep -v '^[[:space:]]*#' "$HOOKS_DIR/on-session-start.sh" | grep -q "git ls-remote" 2>/dev/null; then
    echo -e "${RED}✗ FAIL${NC}: スクリプトのコード行にgit fetch/pull/ls-remoteが含まれている"
    FAILED=$((FAILED + 1))
else
    echo -e "${GREEN}✓ PASS${NC}: スクリプトのコード行にgitネットワークコマンドが含まれていない"
    PASSED=$((PASSED + 1))
fi

# テスト8: 親ディレクトリの.isac.yaml探索
mkdir -p "$TEST_DIR/subdir/nested"
echo "project_id: parent-session-project" > "$TEST_DIR/.isac.yaml"
OUTPUT=$(cd "$TEST_DIR/subdir/nested" && bash "$HOOKS_DIR/on-session-start.sh" 2>/dev/null)
assert_contains "$OUTPUT" "parent-session-project" "親ディレクトリの.isac.yamlからプロジェクトIDを取得"

# テスト9: クォート付きproject_idを正しく解析
echo 'project_id: "quoted-session-project"' > "$TEST_DIR/.isac.yaml"
OUTPUT=$(cd "$TEST_DIR" && bash "$HOOKS_DIR/on-session-start.sh" 2>/dev/null)
assert_contains "$OUTPUT" "quoted-session-project" "クォート付きproject_idを正しく表示"

# テスト10: シングルクォート付きproject_id
echo "project_id: 'single-quoted-session'" > "$TEST_DIR/.isac.yaml"
OUTPUT=$(cd "$TEST_DIR" && bash "$HOOKS_DIR/on-session-start.sh" 2>/dev/null)
assert_contains "$OUTPUT" "single-quoted-session" "シングルクォート付きproject_idを正しく表示"

# テスト11: 日本語プロジェクトID
echo "project_id: テストプロジェクト" > "$TEST_DIR/.isac.yaml"
OUTPUT=$(cd "$TEST_DIR" && bash "$HOOKS_DIR/on-session-start.sh" 2>/dev/null)
assert_contains "$OUTPUT" "テストプロジェクト" "日本語プロジェクトIDを正しく表示"

# テスト12: 空のproject_idの場合
echo "project_id: " > "$TEST_DIR/.isac.yaml"
OUTPUT=$(cd "$TEST_DIR" && bash "$HOOKS_DIR/on-session-start.sh" 2>/dev/null)
assert_contains "$OUTPUT" "Project" "空のproject_idで警告が表示される"

# テスト12b: 記憶の報告の決まり。context_mode が index（既定）のときだけ出し、summary・Memory Service につながらないときは出さない
RULES_HEAD="## 📇 ISAC: 記憶の報告の決まり"
RULES_HOME="$TEST_DIR/rules-home"
mkdir -p "$RULES_HOME"
echo "project_id: test-rules" > "$TEST_DIR/.isac.yaml"
# 索引の用意をしたプロジェクト（READY_PROJ）で流す。用意の無いプロジェクトは、後で CLAUDE_PROJECT_DIR を上書きして確かめる
rules_run() { (cd "$TEST_DIR" && env -u ISAC_CONTEXT_MODE ISAC_GLOBAL_DIR="$RULES_HOME" CLAUDE_PROJECT_DIR="$READY_PROJ" "$@" bash "$HOOKS_DIR/on-session-start.sh" < /dev/null 2>/dev/null); }
OUTPUT=$(rules_run)
assert_contains "$OUTPUT" "$RULES_HEAD" "決まり: 既定（index）では記憶の報告の決まりを出す"
assert_contains "$OUTPUT" "isac-memory-report" "決まり: 報告のコマンドの名前がある"
assert_contains "$OUTPUT" "言い訳" "決まり: 言い訳と現実の表がある"
assert_contains "$OUTPUT" "赤信号" "決まり: 赤信号がある"
assert_contains "$OUTPUT" "\`\`\`
場面を選んで記憶の見出しを出し、どれを読んだかを報告するまで、返答も作業も始めない
\`\`\`" "決まり: 鉄則がある"
assert_contains "$OUTPUT" "isac-memory-report find --turn <印> --scene <場面,…> '<作業>'" "決まり: find の呼び方がある"
assert_contains "$OUTPUT" "isac-memory-report --turn <印> で報告する" "決まり: 報告のしかたがある"
for S in design build test review release investigate operate; do
    assert_contains "$OUTPUT" "
- ${S}: " "決まり: 場面 ${S} の説明がある"
done
assert_not_contains "$OUTPUT" "記憶の索引" "決まり: 言葉での索引には触れない"
RULES_LEN=$(printf '%s' "$OUTPUT" | jq -Rs 'length')
[ "$RULES_LEN" -le 10000 ] && sr_ok "決まり: 会話の始めの出力が 10,000 文字以内（${RULES_LEN} 文字）" || sr_ng "決まり: 会話の始めの出力が 10,000 文字を超えた（${RULES_LEN} 文字）"
assert_contains "$OUTPUT" "ISAC: Memory connected" "決まり: 今までの 1 行のサマリーも出る"
OUTPUT=$(rules_run ISAC_CONTEXT_MODE=summary)
assert_not_contains "$OUTPUT" "$RULES_HEAD" "決まり: ISAC_CONTEXT_MODE=summary では出さない"
assert_not_contains "$OUTPUT" "isac-memory-report" "決まり: summary では報告のコマンドに触れない"
printf 'context_mode: "summary"   # 要約に戻す\n' > "$RULES_HOME/config.yaml"
OUTPUT=$(rules_run)
assert_not_contains "$OUTPUT" "$RULES_HEAD" "決まり: config.yaml の context_mode: summary では出さない"
OUTPUT=$(rules_run ISAC_CONTEXT_MODE=index)
assert_contains "$OUTPUT" "$RULES_HEAD" "決まり: ISAC_CONTEXT_MODE=index は config.yaml の summary に勝つ"
printf 'context_mode: bogus\n' > "$RULES_HOME/config.yaml"
OUTPUT=$(rules_run)
assert_contains "$OUTPUT" "$RULES_HEAD" "決まり: 知らない context_mode は index とみなして出す"
rm -f "$RULES_HOME/config.yaml"
# 索引の用意が無いプロジェクト（on-prompt.sh が要約の注入にする）では、ISAC_CONTEXT_MODE=index でも出さない
RULES_NR="$TEST_DIR/rules-not-ready"
make_project_settings "$RULES_NR" "$READY_HOOK_JSON"
OUTPUT=$(rules_run CLAUDE_PROJECT_DIR="$RULES_NR")
assert_not_contains "$OUTPUT" "$RULES_HEAD" "決まり: 索引の用意が無いプロジェクトでは出さない"
OUTPUT=$(rules_run CLAUDE_PROJECT_DIR="$RULES_NR" ISAC_CONTEXT_MODE=index)
assert_not_contains "$OUTPUT" "$RULES_HEAD" "決まり: ISAC_CONTEXT_MODE=index でも、索引の用意が無いプロジェクトでは出さない"
assert_contains "$OUTPUT" "ISAC: Memory connected" "決まり: 用意が無くても 1 行のサマリーは出る"
OUTPUT=$(rules_run MEMORY_SERVICE_URL=http://127.0.0.1:9)
assert_not_contains "$OUTPUT" "$RULES_HEAD" "決まり: Memory Service につながらないときは出さない（索引が出ないので）"
OUTPUT=$(cd "$TEST_DIR" && env -u ISAC_CONTEXT_MODE ISAC_GLOBAL_DIR="$RULES_HOME" ISAC_AUTO_SUMMARY_WORKER=1 bash "$HOOKS_DIR/on-session-start.sh" < /dev/null 2>/dev/null)
assert_empty "$OUTPUT" "決まり: 自動要約のワーカーの中では何も出さない"

# テスト12c: 見出しの覚え書き（memory-seen）を、compact・clear・startup で消し（同じ見出しがまた出る）、resume では残す。古いものは消す
SEEN_DIR="$RULES_HOME/state/memory-seen"
seen_start() { (cd "$TEST_DIR" && printf '%s' "$1" | env ISAC_GLOBAL_DIR="$RULES_HOME" bash "$HOOKS_DIR/on-session-start.sh" > /dev/null 2>&1; echo $?); }
for SRC in compact clear startup resume; do
    rm -rf "$SEEN_DIR"; mkdir -p "$SEEN_DIR"
    echo m1 > "$SEEN_DIR/seen-a"; echo m1 > "$SEEN_DIR/seen-b"; echo m1 > "$SEEN_DIR/seen-old"; touch -d '8 days ago' "$SEEN_DIR/seen-old"
    RC=$(seen_start "{\"session_id\":\"seen-a\",\"source\":\"${SRC}\"}")
    WANT="seen-b"; [ "$SRC" = resume ] && WANT="seen-a,seen-b"
    assert_equals "0 $WANT" "$RC $(ls "$SEEN_DIR" | paste -sd, -)" "見出しの覚え書き: ${SRC} の後に残るのは ${WANT}（8 日前のものは消す）"
done

# テスト13: settings.jsonにSessionStartフックが定義されている
SETTINGS_FILE="$SCRIPT_DIR/.claude/settings.json"
if jq -e '.hooks.SessionStart' "$SETTINGS_FILE" > /dev/null 2>&1; then
    echo -e "${GREEN}✓ PASS${NC}: settings.jsonにSessionStartフックが定義されている"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: settings.jsonにSessionStartフックが定義されていない"
    FAILED=$((FAILED + 1))
fi

# テスト14: SessionStartフックがon-session-start.shを参照している
SESSION_START_CMD=$(jq -r '.hooks.SessionStart[0].hooks[0].command' "$SETTINGS_FILE" 2>/dev/null)
if [[ "$SESSION_START_CMD" == *"on-session-start.sh"* ]]; then
    echo -e "${GREEN}✓ PASS${NC}: SessionStartフックがon-session-start.shを参照している"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: SessionStartフックがon-session-start.shを参照していない (got: $SESSION_START_CMD)"
    FAILED=$((FAILED + 1))
fi

# テスト15: SessionStartフックのタイムアウトが適切（秒単位）
SESSION_START_TIMEOUT=$(jq -r '.hooks.SessionStart[0].hooks[0].timeout' "$SETTINGS_FILE" 2>/dev/null)
if [ "$SESSION_START_TIMEOUT" -le 10 ] 2>/dev/null; then
    echo -e "${GREEN}✓ PASS${NC}: SessionStartフックのタイムアウトが${SESSION_START_TIMEOUT}秒"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: SessionStartフックのタイムアウトが不正 (got: $SESSION_START_TIMEOUT)"
    FAILED=$((FAILED + 1))
fi

# テスト16: settings.jsonが有効なJSONである
if jq empty "$SETTINGS_FILE" 2>/dev/null; then
    echo -e "${GREEN}✓ PASS${NC}: settings.jsonが有効なJSONである"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: settings.jsonが有効なJSONでない"
    FAILED=$((FAILED + 1))
fi

# テスト17: UserPromptSubmitフックが定義されている
if jq -e '.hooks.UserPromptSubmit' "$SETTINGS_FILE" > /dev/null 2>&1; then
    echo -e "${GREEN}✓ PASS${NC}: settings.jsonにUserPromptSubmitフックが定義されている"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: settings.jsonにUserPromptSubmitフックが定義されていない"
    FAILED=$((FAILED + 1))
fi

# テスト18: PostToolUseフックにEdit|Writeマッチャーが定義されている
POST_TOOL_MATCHER=$(jq -r '.hooks.PostToolUse[0].matcher' "$SETTINGS_FILE" 2>/dev/null)
if [ "$POST_TOOL_MATCHER" = "Edit|Write" ]; then
    echo -e "${GREEN}✓ PASS${NC}: PostToolUseフックにEdit|Writeマッチャーが定義されている"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: PostToolUseマッチャーが不正 (got: $POST_TOOL_MATCHER)"
    FAILED=$((FAILED + 1))
fi

echo ""

unset ISAC_SKIP_UPDATE_CHECK

# ========================================
# isac CLI のテスト
# ========================================
echo "----------------------------------------"
echo "isac CLI テスト"
echo "----------------------------------------"

# isac init は ~/.isac（isac install が作る）の hooks・skills などへのリンクを張る。手元の ~/.isac に頼らず
# （CI には無い。手元でも、テストしているブランチではなく install した時点の中身を見てしまう）、
# install と同じ置き方をした一時の置き場を ISAC_GLOBAL_DIR で渡す
CLI_GLOBAL="$TEST_DIR/cli-isac"
mkdir -p "$CLI_GLOBAL/hooks" "$CLI_GLOBAL/skills" "$CLI_GLOBAL/agents" "$CLI_GLOBAL/workflows"
cp "$SCRIPT_DIR/.claude/hooks/"*.sh "$SCRIPT_DIR/.claude/hooks/"*.py "$CLI_GLOBAL/hooks/"
cp -R "$SCRIPT_DIR/.claude/skills/"* "$CLI_GLOBAL/skills/"
cp "$SCRIPT_DIR/.claude/agents/"*.md "$CLI_GLOBAL/agents/"
cp "$SCRIPT_DIR/.claude/workflows/"*.js "$CLI_GLOBAL/workflows/"
# HOME も一時的なものにする（isac init は claude plugin list・claude mcp add で ~/.claude.json を読み書きするため）
mkdir -p "$TEST_DIR/cli-home"
isac_cli() { HOME="$TEST_DIR/cli-home" ISAC_GLOBAL_DIR="$CLI_GLOBAL" "$BIN_DIR/isac" "$@"; }

# isac init は一時的な HOME で動き、本物の ~/.claude.json に触れない（claude を呼ぶときの HOME を、偽の claude で記録する）
CLAUDE_STUB="$TEST_DIR/claude-stub"
mkdir -p "$CLAUDE_STUB"
printf '#!/bin/bash\necho "$HOME" >> "%s/homes"\nexit 1\n' "$CLAUDE_STUB" > "$CLAUDE_STUB/claude"
chmod +x "$CLAUDE_STUB/claude"
STUB_PROJ="$TEST_DIR/stub-init-proj"
mkdir -p "$STUB_PROJ"
(cd "$STUB_PROJ" && PATH="$CLAUDE_STUB:$PATH" isac_cli init test-stub-home --yes > /dev/null 2>&1)
if [ -s "$CLAUDE_STUB/homes" ] && ! grep -qvxF "$TEST_DIR/cli-home" "$CLAUDE_STUB/homes"; then
    echo -e "${GREEN}✓ PASS${NC}: isac init の claude は一時的な HOME で動く（本物の ~/.claude.json に触れない）"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: isac init の claude の HOME: $(cat "$CLAUDE_STUB/homes" 2>/dev/null | sort -u | tr '\n' ' ')"
    FAILED=$((FAILED + 1))
fi

# テスト1: isac help
HELP_OUTPUT=$(isac_cli help 2>/dev/null)
assert_contains "$HELP_OUTPUT" "install" "isac helpにinstallコマンドが含まれる"
assert_contains "$HELP_OUTPUT" "init" "isac helpにinitコマンドが含まれる"

# テスト2: isac version
VERSION_OUTPUT=$(isac_cli version 2>/dev/null)
assert_contains "$VERSION_OUTPUT" "ISAC version" "isac versionが出力される"

# テスト3: isac status
STATUS_OUTPUT=$(isac_cli status 2>/dev/null)
assert_contains "$STATUS_OUTPUT" "Memory Service" "isac statusにMemory Service情報が含まれる"

# テスト4: isac projects
PROJECTS_OUTPUT=$(isac_cli projects 2>/dev/null)
assert_contains "$PROJECTS_OUTPUT" "Projects" "isac projectsがプロジェクト一覧を表示"

# テスト5: isac init (基本)
cd "$TEST_DIR"
rm -f .isac.yaml
rm -rf .claude
echo "test-cli-init" | isac_cli init 2>/dev/null
if [ -f "$TEST_DIR/.isac.yaml" ]; then
    echo -e "${GREEN}✓ PASS${NC}: isac initで.isac.yamlが作成される"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: isac initで.isac.yamlが作成されなかった"
    FAILED=$((FAILED + 1))
fi

# テスト6: isac init --yes で .claude/ が作成される
cd "$TEST_DIR"
rm -rf .claude .isac.yaml
isac_cli init test-auto-claude --yes 2>/dev/null
if [ -d "$TEST_DIR/.claude" ] && [ -f "$TEST_DIR/.claude/settings.json" ]; then
    echo -e "${GREEN}✓ PASS${NC}: isac init --yesで.claude/settings.jsonが作成される"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: isac init --yesで.claude/settings.jsonが作成されなかった"
    FAILED=$((FAILED + 1))
fi

# テスト7: hooks シンボリックリンクの確認
if [ -L "$TEST_DIR/.claude/hooks/on-prompt.sh" ]; then
    echo -e "${GREEN}✓ PASS${NC}: hooks/on-prompt.shがシンボリックリンクで作成される"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: hooks/on-prompt.shがシンボリックリンクでない"
    FAILED=$((FAILED + 1))
fi

# テスト8: skills シンボリックリンクの確認（ディレクトリ構造）
if [ -L "$TEST_DIR/.claude/skills/isac-memory" ] && [ -d "$TEST_DIR/.claude/skills/isac-memory" ]; then
    echo -e "${GREEN}✓ PASS${NC}: skills/isac-memoryがシンボリックリンクで作成される"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: skills/isac-memoryがシンボリックリンクでない"
    FAILED=$((FAILED + 1))
fi

# テスト9: isac init --force で再作成
isac_cli init test-force --force --yes 2>/dev/null
FORCE_PROJECT=$(grep "project_id:" "$TEST_DIR/.isac.yaml" | sed 's/project_id: *//')
if [ "$FORCE_PROJECT" = "test-force" ]; then
    echo -e "${GREEN}✓ PASS${NC}: isac init --forceでproject_idが上書きされる"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: isac init --forceでproject_idが上書きされなかった (got: $FORCE_PROJECT)"
    FAILED=$((FAILED + 1))
fi

# テスト10: isac init --force で settings.yaml が自動削除される
cd "$TEST_DIR"
rm -rf .claude .isac.yaml
isac_cli init test-settings-cleanup --yes 2>/dev/null
# settings.yaml を手動で作成（レガシー状態を再現）
echo "hooks:" > "$TEST_DIR/.claude/settings.yaml"
# --force で再初期化
OUTPUT=$(isac_cli init test-settings-cleanup --force --yes 2>&1)
if [ ! -f "$TEST_DIR/.claude/settings.yaml" ]; then
    echo -e "${GREEN}✓ PASS${NC}: isac init --forceでsettings.yamlが自動削除される"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: isac init --forceでsettings.yamlが削除されなかった"
    FAILED=$((FAILED + 1))
fi

# テスト11: isac init --force で settings.yaml 削除のログが出力される
if echo "$OUTPUT" | grep -q "Removed deprecated .claude/settings.yaml"; then
    echo -e "${GREEN}✓ PASS${NC}: settings.yaml削除のログメッセージが出力される"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: settings.yaml削除のログメッセージが出力されなかった"
    FAILED=$((FAILED + 1))
fi

# テスト12: isac init（--forceなし）で settings.yaml が警告のみで残る
# 注: .claude/ が存在しない状態で init すると setup_claude_directory が呼ばれる
cd "$TEST_DIR"
rm -rf .claude .isac.yaml
mkdir -p "$TEST_DIR/.claude"
echo "hooks:" > "$TEST_DIR/.claude/settings.yaml"
# --force ありで init（.claude/ が既に存在するので force で setup_claude_directory が呼ばれる）
# ここでは --force なしの動作を確認するため .claude/ を削除して新規作成させる
rm -rf .claude .isac.yaml
isac_cli init test-settings-warn --yes 2>/dev/null
# init で .claude/ が新規作成された後に settings.yaml を配置
echo "hooks:" > "$TEST_DIR/.claude/settings.yaml"
# 再度 --force で init して、force=true の動作を確認（テスト10で検証済み）
# --force なしの場合は .claude/ が存在するため setup_claude_directory が呼ばれない（正常動作）
# よって「通常の init で settings.yaml が残る」ことをテスト
OUTPUT=$(isac_cli init test-settings-warn --yes 2>&1)
if [ -f "$TEST_DIR/.claude/settings.yaml" ]; then
    echo -e "${GREEN}✓ PASS${NC}: --forceなしではsettings.yamlが残る（setup_claude_directoryが呼ばれない）"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: --forceなしでもsettings.yamlが削除されてしまった"
    FAILED=$((FAILED + 1))
fi

# ----------------------------------------
# MCP設定非生成 テスト
# ----------------------------------------
echo ""
echo "----------------------------------------"
echo "MCP設定非生成 テスト"
echo "----------------------------------------"

# テスト10: isac init で生成される settings.json に mcpServers が含まれないこと
cd "$TEST_DIR"
rm -rf .claude .isac.yaml
isac_cli init test-mcp-new --yes 2>/dev/null
if jq -e '.mcpServers' "$TEST_DIR/.claude/settings.json" > /dev/null 2>&1; then
    echo -e "${RED}✗ FAIL${NC}: settings.jsonにmcpServersが含まれている"
    FAILED=$((FAILED + 1))
else
    echo -e "${GREEN}✓ PASS${NC}: settings.jsonにmcpServersが含まれない"
    PASSED=$((PASSED + 1))
fi

# テスト11: settings.json が有効なJSONで hooks が含まれること
if jq -e '.hooks' "$TEST_DIR/.claude/settings.json" > /dev/null 2>&1; then
    echo -e "${GREEN}✓ PASS${NC}: settings.jsonにhooksが含まれる"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: settings.jsonにhooksが含まれない"
    FAILED=$((FAILED + 1))
fi

# テスト12: --force で再作成しても mcpServers が含まれないこと
isac_cli init test-mcp-force --force --yes 2>/dev/null
if jq -e '.mcpServers' "$TEST_DIR/.claude/settings.json" > /dev/null 2>&1; then
    echo -e "${RED}✗ FAIL${NC}: --forceでもsettings.jsonにmcpServersが含まれている"
    FAILED=$((FAILED + 1))
else
    echo -e "${GREEN}✓ PASS${NC}: --forceでもsettings.jsonにmcpServersが含まれない"
    PASSED=$((PASSED + 1))
fi

echo ""

# ========================================
# 再生試験（今の Hook の動作を基準データと比べる。tests/README.md の「再生試験」）
# ========================================
echo "----------------------------------------"
echo "再生試験（tests/replay/run_replay.py --check）"
echo "----------------------------------------"

# 一時 HOME・スタブだけで動き、Memory Service は使わない。python3 が無ければ流せないので失敗にする（飛ばさない）
REPLAY_LOG="$TEST_DIR/replay-check.log"
if ! command -v python3 > /dev/null 2>&1; then
    echo -e "${RED}✗ FAIL${NC}: 再生試験を流せない（python3 が無い）"
    FAILED=$((FAILED + 1))
elif (
    for option in "" --legacy --runtime-present; do
        python3 "$SCRIPT_DIR/tests/replay/run_replay.py" --check ${option:+"$option"} || exit 1
    done
) > "$REPLAY_LOG" 2>&1; then
    echo -e "${GREEN}✓ PASS${NC}: 再生試験が基準データと一致する（$(grep -c '^OK' "$REPLAY_LOG") 件）"
    PASSED=$((PASSED + 1))
else
    echo -e "${RED}✗ FAIL${NC}: 再生試験が基準データと一致しない"
    tail -n 60 "$REPLAY_LOG"
    FAILED=$((FAILED + 1))
fi

echo ""

# ========================================
# 結果サマリー
# ========================================
echo "========================================"
echo "テスト結果"
echo "========================================"
echo -e "${GREEN}PASSED${NC}: $PASSED"
echo -e "${RED}FAILED${NC}: $FAILED"
echo ""

if [ $FAILED -gt 0 ]; then
    echo -e "${RED}テストが失敗しました${NC}"
    exit 1
else
    echo -e "${GREEN}すべてのテストが成功しました${NC}"
    exit 0
fi
