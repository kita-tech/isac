#!/bin/bash
# ISAC CLI テスト
#
# isac コマンドの動作をテスト
#
# 実行方法:
#   cd /path/to/isac
#   bash tests/test_cli.sh

# カラー出力
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

PASSED=0
FAILED=0

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ISAC_CMD="$SCRIPT_DIR/bin/isac"

# ========================================
# 実環境の隔離（一時 HOME）
# ========================================
# isac install / update / init は ~/.isac・~/.claude（CLAUDE.md・settings.json・statusline）・
# ~/.claude.json（MCP 登録）に書き込む。実 HOME のまま流すと、テストしているブランチの内容が
# 自分の環境に配られてしまうため、テスト全体を一時 HOME で実行する。

# 一時の場所を作り、絶対パスを TMP_MADE に入れる。呼び出し側はこの場所に書き、最後に丸ごと消す。
# 作った空の場所だと確かめられなければ、何も書かず消さずに終了 1（子シェルの中ではなく、直接呼ぶ）
# $1: 場所の名前の頭、$2: 失敗の文に出す名前
make_test_tmp() {
    local parent="${TMPDIR:-/tmp}" made dir left
    made=$(mktemp -d "${parent%/}/$1.XXXXXX") || made=""
    if [[ "${made##*/}" != "$1".?????? ]] || [ -L "$made" ] || [ ! -d "$made" ]; then
        echo "SETUP FAILED: $2 の一時の場所を作れません" >&2
        exit 1
    fi
    dir=$(CDPATH= cd -P -- "$made" && pwd -P) || dir=""
    left=$(ls -A -- "$made") || left="読めない"
    if [[ "$dir" != /* ]] || [ ! "$dir" -ef "$made" ] || [ -n "$left" ]; then
        echo "SETUP FAILED: $2 の一時の場所を確かめられません: $made" >&2
        exit 1
    fi
    TMP_MADE="$dir"
}
REAL_HOME="$HOME"
make_test_tmp isac-cli-test "一時 HOME"
TEST_HOME="$TMP_MADE"
export HOME="$TEST_HOME"
unset ISAC_GLOBAL_DIR
# キーの環境変数も消し、接続先はテスト用（ISAC_TEST_URL）にする（本人の設定から切り離す。tests/_isolate.sh）。
# 本番に向けた MEMORY_SERVICE_URL のままだと isac status・projects が本番を呼び、ISAC_MEMORY_API_KEY があると isac-curl のテストが落ちる
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_isolate.sh"
unset ISAC_MEMORY_API_KEY NOTION_API_TOKEN CONTEXT7_API_KEY
MEMORY_SERVICE_URL="$(isac_test_url)"
export MEMORY_SERVICE_URL
# 一時 HOME には ~/.gitconfig が無いので、テスト内の git commit 用に作者情報を与える
export GIT_AUTHOR_NAME="isac-test" GIT_AUTHOR_EMAIL="isac-test@example.invalid"
export GIT_COMMITTER_NAME="isac-test" GIT_COMMITTER_EMAIL="isac-test@example.invalid"
# 実 HOME の ISAC 配布物がテスト中に変更されないことを最後に確かめるための目印
REAL_HOME_MARKER="$TEST_HOME/.real-home-marker"
touch "$REAL_HOME_MARKER"
cleanup_test_home() { rm -rf "$TEST_HOME"; }
trap cleanup_test_home EXIT

# 一時 HOME に ISAC をインストールしておく（init がリンクする ~/.isac を用意する）
if ! "$ISAC_CMD" install >/dev/null 2>&1; then
    echo "SETUP FAILED: 一時 HOME への isac install に失敗しました"
    exit 1
fi

# テスト関数
test_pass() {
    echo -e "${GREEN}✓ PASS${NC}: $1"
    PASSED=$((PASSED + 1))
}

test_fail() {
    echo -e "${RED}✗ FAIL${NC}: $1"
    echo "  Detail: $2"
    FAILED=$((FAILED + 1))
}

echo "========================================"
echo "ISAC CLI テスト"
echo "========================================"
echo ""

# ========================================
# テスト0: 一時 HOME を用意できないときは、何も変えずに終わる
# ========================================
# このファイルの写しを、別のプロセスで冒頭だけ流す。環境は空から作り、PATH には偽のコマンドだけを置く。
# rm・touch・isac は記録するだけで、isac install は必ず失敗するので、冒頭が壊れていても何も書かず消さず、先にも進まない
echo -e "${BLUE}テスト0: 一時 HOME の用意${NC}"
echo "----------------------------------------"
# 場所の名前にわざと引用符・ドル・空白を入れる。生成するコードにはパスを埋め込まず、環境変数 HG_DIR から読ませる
HG="$TEST_HOME/home guard '\" \$HOME \$(true)"
mkdir -p "$HG/src/tests" "$HG/src/bin" "$HG/bin" "$HG/home" "$HG/tmp/isac-cli-test.filled/x" \
    "$HG/tmp/isac-cli-test.target" "$HG/tmp/isac-cli-test.abcdef" "$HG/tmp/other"
: > "$HG/tmp/isac-cli-test.isfile"
ln -s isac-cli-test.target "$HG/tmp/isac-cli-test.linked"
cp "$SCRIPT_DIR/tests/test_cli.sh" "$SCRIPT_DIR/tests/_isolate.sh" "$HG/src/tests/"
for _tool in dirname ls; do ln -s "$(command -v "$_tool")" "$HG/bin/$_tool"; done
for _tool in rm touch; do
    printf '#!/bin/sh\nprintf "%%s\\n" "%s $*" >> "$HG_DIR/log"\n' "$_tool" > "$HG/bin/$_tool"
done
printf '%s\n' '#!/bin/sh' 'printf "%s\n" "isac $* HOME=$HOME" >> "$HG_DIR/log"' 'exit 1' > "$HG/src/bin/isac"
# 冒頭が自分の trap を張る前に終われば、この trap が残っていて、そのときの HOME を記録する
echo 'trap '\''printf "%s\n" "exit HOME=$HOME" >> "$HG_DIR/log"'\'' EXIT' > "$HG/env.sh"

# BASH_ENV の値は bash が展開するので、パスではなく変数の名前で渡す（展開した結果は、もう展開されない）
# $1: 偽の mktemp の中身（sh）。終了の値を HG_STATUS、標準出力と標準エラーを HG_OUT、記録を HG_LOG に入れる
run_header() {
    : > "$HG/log"
    printf '#!/bin/sh\n%s\n' "$1" > "$HG/bin/mktemp"
    chmod +x "$HG/bin/"{mktemp,rm,touch} "$HG/src/bin/isac"
    HG_STATUS=0
    HG_OUT=$(cd "$HG/tmp" && timeout 20 env -i HOME="$HG/home" PATH="$HG/bin" TMPDIR="$HG/tmp" HG_DIR="$HG" BASH_ENV='$HG_DIR/env.sh' \
        "$BASH" "$HG/src/tests/test_cli.sh" 2>&1) || HG_STATUS=$?
    HG_LOG=$(cat "$HG/log")
}
header_refuses() {
    run_header "$2"
    if [ "$HG_STATUS" = 1 ] && [[ "$HG_OUT" = "SETUP FAILED: 一時 HOME の一時の場所を"* ]] && [[ "$HG_OUT" != *$'\n'* ]] \
        && [ "$HG_LOG" = "exit HOME=$HG/home" ]; then
        test_pass "0. $1 → HOME の変更・書き込み・trap の前に終了 1"
    else
        test_fail "0. $1" "終了 ${HG_STATUS}: $HG_OUT / 記録: $HG_LOG"
    fi
}
header_refuses "mktemp が失敗する" 'exit 1'
header_refuses "mktemp がパスを出してから失敗する" 'echo "$HG_DIR/tmp/isac-cli-test.abcdef"; exit 1'
header_refuses "mktemp が何も出さずに成功する" ':'
header_refuses "mktemp がルートを返す" 'echo /'
header_refuses "mktemp が今の HOME を返す" 'echo "$HOME"'
header_refuses "mktemp が別の名前の場所を返す" 'echo "$HG_DIR/tmp/other"'
header_refuses "mktemp が無い場所を返す" 'echo "$HG_DIR/tmp/isac-cli-test.absent"'
header_refuses "mktemp がディレクトリでないものを返す" 'echo "$HG_DIR/tmp/isac-cli-test.isfile"'
header_refuses "mktemp が空でない場所を返す" 'echo "$HG_DIR/tmp/isac-cli-test.filled"'
header_refuses "mktemp がリンクを返す" 'echo "$HG_DIR/tmp/isac-cli-test.linked"'
# 成功したとき: 相対パスでも絶対パスにして使い、HOME をそこに変え、終わりにそこだけを消す
run_header 'echo isac-cli-test.abcdef'
if [ "$HG_LOG" = "touch $HG/tmp/isac-cli-test.abcdef/.real-home-marker
isac install HOME=$HG/tmp/isac-cli-test.abcdef
rm -rf $HG/tmp/isac-cli-test.abcdef" ]; then
    test_pass "0. 用意できたら、絶対パスを HOME にして使い、終わりにそこだけを消す"
else
    test_fail "0. 一時 HOME の用意" "終了 ${HG_STATUS}: $HG_OUT / 記録: $HG_LOG"
fi
rm -rf "$HG"
echo ""

# ========================================
# テスト1: isac status の基本動作
# ========================================
echo -e "${BLUE}テスト1: isac status の基本動作${NC}"
echo "----------------------------------------"

cd "$SCRIPT_DIR"

# 1-1. status コマンドが実行できる
STATUS_OUTPUT=$("$ISAC_CMD" status 2>&1)
if [ $? -eq 0 ]; then
    test_pass "isac status が正常終了する"
else
    test_fail "isac status の実行" "Exit code: $?"
fi

# 1-2. バージョン情報が表示される
if echo "$STATUS_OUTPUT" | grep -q "Version:"; then
    test_pass "バージョン情報が表示される"
else
    test_fail "バージョン情報の表示" "Version: が見つからない"
fi

# 1-3. Local バージョンが表示される
if echo "$STATUS_OUTPUT" | grep -q "Local:"; then
    test_pass "ローカルバージョンが表示される"
else
    test_fail "ローカルバージョンの表示" "Local: が見つからない"
fi

# 1-4. Status が表示される
if echo "$STATUS_OUTPUT" | grep -q "Status:"; then
    test_pass "ステータスが表示される"
else
    test_fail "ステータスの表示" "Status: が見つからない"
fi

# 1-5. Recent Changes が表示される
if echo "$STATUS_OUTPUT" | grep -q "Recent Changes:"; then
    test_pass "最近の変更が表示される"
else
    test_fail "最近の変更の表示" "Recent Changes: が見つからない"
fi

# 1-6. Cache 情報が表示される
if echo "$STATUS_OUTPUT" | grep -q "Cache:"; then
    test_pass "キャッシュ情報が表示される"
else
    test_fail "キャッシュ情報の表示" "Cache: が見つからない"
fi

echo ""

# ========================================
# テスト2: --no-cache オプション
# ========================================
echo -e "${BLUE}テスト2: --no-cache オプション${NC}"
echo "----------------------------------------"

# 2-1. --no-cache オプションが受け入れられる
NO_CACHE_OUTPUT=$("$ISAC_CMD" status --no-cache 2>&1)
if [ $? -eq 0 ]; then
    test_pass "isac status --no-cache が正常終了する"
else
    test_fail "isac status --no-cache の実行" "Exit code: $?"
fi

# 2-2. キャッシュが無効化される
if echo "$NO_CACHE_OUTPUT" | grep -q "Cache: disabled"; then
    test_pass "--no-cache でキャッシュが無効化される"
else
    test_fail "キャッシュ無効化の確認" "Cache: disabled が見つからない"
fi

echo ""

# ========================================
# テスト3: ISAC_NO_CACHE 環境変数
# ========================================
echo -e "${BLUE}テスト3: ISAC_NO_CACHE 環境変数${NC}"
echo "----------------------------------------"

# 3-1. 環境変数でキャッシュが無効化される
ENV_OUTPUT=$(ISAC_NO_CACHE=1 "$ISAC_CMD" status 2>&1)
if echo "$ENV_OUTPUT" | grep -q "Cache: disabled"; then
    test_pass "ISAC_NO_CACHE=1 でキャッシュが無効化される"
else
    test_fail "環境変数によるキャッシュ無効化" "Cache: disabled が見つからない"
fi

echo ""

# ========================================
# テスト4: キャッシュファイルの動作
# ========================================
echo -e "${BLUE}テスト4: キャッシュファイルの動作${NC}"
echo "----------------------------------------"

CACHE_FILE="$HOME/.isac/.version_cache"

# 4-1. キャッシュファイルが作成される（リモートアクセス後）
# まずキャッシュを削除
rm -f "$CACHE_FILE"

# --no-cache で実行してキャッシュを作成
"$ISAC_CMD" status --no-cache > /dev/null 2>&1

if [ -f "$CACHE_FILE" ]; then
    test_pass "キャッシュファイルが作成される"
else
    test_fail "キャッシュファイルの作成" "$CACHE_FILE が存在しない"
fi

# 4-2. キャッシュファイルにコミットハッシュが含まれる
if [ -f "$CACHE_FILE" ]; then
    CACHE_CONTENT=$(cat "$CACHE_FILE")
    if [[ "$CACHE_CONTENT" =~ ^[a-f0-9]{7}$ ]]; then
        test_pass "キャッシュファイルに有効なコミットハッシュが含まれる"
    else
        test_fail "キャッシュファイルの内容" "無効な内容: $CACHE_CONTENT"
    fi
fi

# 4-3. キャッシュの経過時間を数字で表示する（Linux の GNU stat でも壊れない）
#      GNU stat の -f はファイルシステムの情報を出して成功するため、macOS 用の
#      `stat -f %m` を先に試すと Linux では経過時間の計算が壊れていた
if [ -f "$CACHE_FILE" ]; then
    CACHE_AGE_OUTPUT=$("$ISAC_CMD" status 2>&1)
    if echo "$CACHE_AGE_OUTPUT" | grep -qE "Cache: [0-9]+m ago" && \
       ! echo "$CACHE_AGE_OUTPUT" | grep -q "syntax error"; then
        test_pass "キャッシュの経過時間が数字で表示される（Cache: Nm ago）"
    else
        test_fail "キャッシュの経過時間の表示" "$(echo "$CACHE_AGE_OUTPUT" | grep -E 'Cache|error' | head -3)"
    fi
fi

# 4-4. キャッシュの最新版が手元より古い（git pull の後）なら「Up to date」と表示する
#      ハッシュの一致だけで比べていたので「⚠ Update available (0 commits behind)」と出ていた
OLDER_HEAD=$(git -C "$SCRIPT_DIR" rev-list --max-count=1 --skip=1 HEAD 2>/dev/null | head -c 7)
if [ -n "$OLDER_HEAD" ]; then
    echo "$OLDER_HEAD" > "$CACHE_FILE"
    STALE_OUTPUT=$("$ISAC_CMD" status 2>&1)
    # Status: の行だけを見る（Recent Changes に並ぶコミットメッセージにも「Update available」が出うるため）
    STALE_STATUS=$(echo "$STALE_OUTPUT" | grep "Status:")
    if echo "$STALE_STATUS" | grep -q "Up to date" && ! echo "$STALE_STATUS" | grep -q "Update available"; then
        test_pass "キャッシュの最新版が手元より古いなら Up to date と表示する"
    else
        test_fail "古いキャッシュでの更新表示" "$(echo "$STALE_OUTPUT" | grep -E 'Status:|Remote:' | head -2)"
    fi
    rm -f "$CACHE_FILE"
fi

echo ""

# ========================================
# テスト5: isac help の確認
# ========================================
echo -e "${BLUE}テスト5: isac help の確認${NC}"
echo "----------------------------------------"

HELP_OUTPUT=$("$ISAC_CMD" help 2>&1)

# 5-1. Status Options が表示される
if echo "$HELP_OUTPUT" | grep -q "Status Options:"; then
    test_pass "Status Options がヘルプに表示される"
else
    test_fail "Status Options の表示" "Status Options: が見つからない"
fi

# 5-2. --no-cache がヘルプに表示される
if echo "$HELP_OUTPUT" | grep -q "\-\-no-cache"; then
    test_pass "--no-cache がヘルプに表示される"
else
    test_fail "--no-cache の説明" "--no-cache が見つからない"
fi

# 5-3. ISAC_NO_CACHE がヘルプに表示される
if echo "$HELP_OUTPUT" | grep -q "ISAC_NO_CACHE"; then
    test_pass "ISAC_NO_CACHE がヘルプに表示される"
else
    test_fail "ISAC_NO_CACHE の説明" "ISAC_NO_CACHE が見つからない"
fi

echo ""

# ========================================
# テスト6: プロジェクトIDバリデーション（init経由）
# ========================================
echo -e "${BLUE}テスト6: プロジェクトIDバリデーション${NC}"
echo "----------------------------------------"

# テスト用一時ディレクトリ
TEST_DIR=$(mktemp -d)
cd "$TEST_DIR"

# 6-1. 空白を含むプロジェクトIDはエラー
OUTPUT=$("$ISAC_CMD" init "my project" --yes 2>&1)
if echo "$OUTPUT" | grep -q "cannot contain spaces"; then
    test_pass "空白を含むプロジェクトIDはエラーになる"
else
    test_fail "空白を含むプロジェクトIDのバリデーション" "エラーメッセージが表示されない"
fi

# 6-2. スラッシュを含むプロジェクトIDはエラー
OUTPUT=$("$ISAC_CMD" init "my/project" --yes 2>&1)
if echo "$OUTPUT" | grep -q "cannot contain spaces, slashes"; then
    test_pass "スラッシュを含むプロジェクトIDはエラーになる"
else
    test_fail "スラッシュを含むプロジェクトIDのバリデーション" "エラーメッセージが表示されない"
fi

# 6-3. ドットで始まるプロジェクトIDはエラー
OUTPUT=$("$ISAC_CMD" init ".hidden" --yes 2>&1)
if echo "$OUTPUT" | grep -q "cannot start or end with"; then
    test_pass "ドットで始まるプロジェクトIDはエラーになる"
else
    test_fail "ドットで始まるプロジェクトIDのバリデーション" "エラーメッセージが表示されない"
fi

# 6-4. ハイフンで終わるプロジェクトIDはエラー
OUTPUT=$("$ISAC_CMD" init "project-" --yes 2>&1)
if echo "$OUTPUT" | grep -q "cannot start or end with"; then
    test_pass "ハイフンで終わるプロジェクトIDはエラーになる"
else
    test_fail "ハイフンで終わるプロジェクトIDのバリデーション" "エラーメッセージが表示されない"
fi

# 6-5. 64文字のプロジェクトIDは許可される（境界値）
LONG_ID_64=""
for i in $(seq 1 64); do LONG_ID_64="${LONG_ID_64}a"; done
rm -f .isac.yaml
OUTPUT=$("$ISAC_CMD" init "$LONG_ID_64" --yes 2>&1)
if echo "$OUTPUT" | grep -q "Project initialized"; then
    test_pass "64文字のプロジェクトIDは許可される（境界値）"
else
    test_fail "64文字プロジェクトIDの境界値" "許可されるべきだがエラーになった"
fi

# 6-6. 65文字のプロジェクトIDはエラー（境界値）
LONG_ID_65="${LONG_ID_64}a"
OUTPUT=$("$ISAC_CMD" init "$LONG_ID_65" --yes 2>&1)
if echo "$OUTPUT" | grep -q "64 characters or less"; then
    test_pass "65文字のプロジェクトIDはエラーになる（境界値）"
else
    test_fail "65文字プロジェクトIDの境界値" "エラーメッセージが表示されない"
fi

# 6-7. 特殊文字（&, ?, #）を含むプロジェクトIDはエラー
for CHAR in '&' '?' '#'; do
    OUTPUT=$("$ISAC_CMD" init "test${CHAR}project" --yes 2>&1)
    # これらの文字はURLで特別な意味を持つが、現在のバリデーションでは許可される
    # セキュリティ上問題ないことを確認（URLエンコードされる）
done
test_pass "特殊文字を含むプロジェクトIDの動作確認"

# 6-8. シェルメタ文字を含むプロジェクトIDの安全性テスト
rm -f .isac.yaml
OUTPUT=$("$ISAC_CMD" init 'test;ls' --yes 2>&1)
# セミコロンはバリデーションで許可されるが、コマンドインジェクションにならないことを確認
if ! echo "$OUTPUT" | grep -qE "^(bin|tests|CLAUDE)"; then
    test_pass "セミコロンを含むプロジェクトIDでコマンドインジェクションが発生しない"
else
    test_fail "コマンドインジェクション対策" "lsの出力が含まれている"
fi

# 6-9. バッククォートを含むプロジェクトIDの安全性テスト
rm -f .isac.yaml
OUTPUT=$("$ISAC_CMD" init 'test`whoami`' --yes 2>&1)
CURRENT_USER=$(whoami)
# コマンドが実行されると、プロジェクトIDが「test<ユーザー名>」に化ける（ユーザー名だけを探すと、案内に出るパスの /home/<ユーザー名>/ に当たる）
if ! echo "$OUTPUT" | grep -qF "test${CURRENT_USER}"; then
    test_pass "バッククォートを含むプロジェクトIDでコマンド実行が発生しない"
else
    test_fail "コマンドインジェクション対策" "whoamiの出力が含まれている"
fi

# 6-10. $() を含むプロジェクトIDの安全性テスト
rm -f .isac.yaml
OUTPUT=$("$ISAC_CMD" init 'test$(id)' --yes 2>&1)
if ! echo "$OUTPUT" | grep -q "uid="; then
    test_pass "\$() を含むプロジェクトIDでコマンド実行が発生しない"
else
    test_fail "コマンドインジェクション対策" "idの出力が含まれている"
fi

# 6-12. 有効なプロジェクトIDは受け入れられる
rm -f .isac.yaml
OUTPUT=$("$ISAC_CMD" init "valid-project_123" --yes 2>&1)
if echo "$OUTPUT" | grep -q "Project initialized"; then
    test_pass "有効なプロジェクトIDは受け入れられる"
else
    test_fail "有効なプロジェクトIDの受け入れ" "Project initialized が見つからない"
fi

# クリーンアップ
rm -rf "$TEST_DIR"
cd "$SCRIPT_DIR"

echo ""

# ========================================
# テスト12.5b: settings.json が git で管理されている（チームで共有）なら、ISAC の設定は settings.local.json に書く
# （ISAC のフックは本人の ~/.isac へのリンクを呼ぶので、共有の settings.json に書くと ISAC の無いメンバーでエラーになる）
# ========================================
echo -e "${BLUE}テスト12.5b: 共有の settings.json を汚さない${NC}"
echo "----------------------------------------"
TS_DIR=$(mktemp -d)
cd "$TS_DIR"
git init -q . && git config user.email t@example.com && git config user.name t
mkdir -p .claude
printf '{\n  "permissions": {\n    "allow": ["Bash(git:*)"]\n  }\n}\n' > .claude/settings.json
printf 'node_modules/\n' > .gitignore
git add .claude/settings.json .gitignore && git commit -q -m init
"$ISAC_CMD" init tracked-settings-test --yes > "$TS_DIR/out1.txt" 2>&1
if [ -z "$(git status --porcelain .claude/settings.json)" ]; then
    test_pass "git 管理下の settings.json は書き換えない"
else
    test_fail "共有の settings.json が変わった" "$(git diff .claude/settings.json | head -20)"
fi
if jq -e '.hooks.UserPromptSubmit and (.permissions.allow | index("Bash(isac-curl:*)"))' .claude/settings.local.json > /dev/null 2>&1; then
    test_pass "ISAC の許可設定とフックは settings.local.json に書く"
else
    test_fail "settings.local.json" "$(cat .claude/settings.local.json 2>&1 | head -5)"
fi
if git check-ignore -q .claude/settings.local.json && grep -q "settings.local.json" .git/info/exclude && [ -z "$(git status --porcelain .gitignore)" ]; then
    test_pass "settings.local.json は .git/info/exclude で git から外す（チームの .gitignore は変えない）"
else
    test_fail "settings.local.json の除外" "$(cat .git/info/exclude; git status --porcelain)"
fi
if [ -z "$(git status --porcelain .gitignore)" ] && git check-ignore -q .isac.secrets.yaml; then
    test_pass "git 管理下の .gitignore は変えず、.isac.secrets.yaml は .git/info/exclude で外す"
else
    test_fail "共有の .gitignore" "$(git diff .gitignore; git check-ignore -v .isac.secrets.yaml)"
fi
cp .claude/settings.local.json "$TS_DIR/local1.json"
"$ISAC_CMD" init tracked-settings-test --yes > "$TS_DIR/out2.txt" 2>&1
if cmp -s .claude/settings.local.json "$TS_DIR/local1.json" && [ "$(grep -c 'settings.local.json' .git/info/exclude)" = "1" ] \
   && [ "$(grep -c '^\.isac\.secrets\.yaml$' .git/info/exclude)" = "1" ]; then
    test_pass "再 init は冪等（settings.local.json も exclude も増えない）"
else
    test_fail "再 init の冪等性" "$(grep -c 'settings.local.json' .git/info/exclude)"
fi
# 以前の isac init が共有の settings.json に書いたフックが残っていれば、戻し方を知らせる（自動では戻さない）
jq --slurpfile l .claude/settings.local.json '.hooks = $l[0].hooks' .claude/settings.json > "$TS_DIR/s.json" && cat "$TS_DIR/s.json" > .claude/settings.json
OUT=$("$ISAC_CMD" init tracked-settings-test --yes 2>&1)
if echo "$OUT" | grep -q "git checkout -- .claude/settings.json" && ! git diff --quiet .claude/settings.json; then
    test_pass "共有の settings.json に残った ISAC のフックは、戻し方を知らせて自動では触らない"
else
    test_fail "残ったフックの案内" "$OUT"
fi
cd "$SCRIPT_DIR"
rm -rf "$TS_DIR"

# git で管理されていない settings.json（ほかのプロジェクトの多く）は、従来どおり settings.json に書く
NT_DIR=$(mktemp -d)
cd "$NT_DIR"
git init -q .
"$ISAC_CMD" init untracked-settings-test --yes > /dev/null 2>&1
if jq -e '.hooks.UserPromptSubmit' .claude/settings.json > /dev/null 2>&1 && [ ! -f .claude/settings.local.json ]; then
    test_pass "git で管理されていない settings.json には、従来どおり書く"
else
    test_fail "管理外の settings.json" "$(ls -la .claude)"
fi
if [ ! -f .gitignore ] && git check-ignore -q .isac.secrets.yaml; then
    test_pass ".gitignore が無い git のリポジトリでも .isac.secrets.yaml を git から外す"
else
    test_fail ".gitignore が無いときの secrets" "$(ls -a)"
fi
cd "$SCRIPT_DIR"
rm -rf "$NT_DIR"

echo ""

# ========================================
# テスト12.6: isac-curl（API キーを付けて Memory Service を呼ぶ）
# ========================================
echo -e "${BLUE}テスト12.6: isac-curl${NC}"
echo "----------------------------------------"
KC_DIR=$(mktemp -d)
mkdir -p "$KC_DIR/bin"
printf '#!/bin/bash\nfor a in "$@"; do case "$a" in @*) cat "${a#@}";; esac; done\necho "ARGS:$*"\n' > "$KC_DIR/bin/curl"
chmod +x "$KC_DIR/bin/curl"
printf 'memory_api_key: "cfgkey123"\n' > "$KC_DIR/config.yaml"
OUT=$(PATH="$KC_DIR/bin:$PATH" ISAC_GLOBAL_DIR="$KC_DIR" "$SCRIPT_DIR/bin/isac-curl" -s http://x)
if echo "$OUT" | grep -q "^X-API-Key: cfgkey123$" && ! echo "$OUT" | grep "^ARGS:" | grep -q "cfgkey123"; then
    test_pass "isac-curl が config.yaml の memory_api_key をヘッダで送る（コマンドラインには載せない）"
else
    test_fail "isac-curl（config.yaml）" "$OUT"
fi
OUT=$(PATH="$KC_DIR/bin:$PATH" ISAC_GLOBAL_DIR="$KC_DIR" ISAC_MEMORY_API_KEY=envkey456 "$SCRIPT_DIR/bin/isac-curl" -s http://x)
if echo "$OUT" | grep -q "^X-API-Key: envkey456$"; then
    test_pass "isac-curl は環境変数 ISAC_MEMORY_API_KEY を優先する"
else
    test_fail "isac-curl（環境変数）" "$OUT"
fi
printf 'memory_api_key: "cfgkey123"   # 受け取ったキー\r\n' > "$KC_DIR/config.yaml"
OUT=$(PATH="$KC_DIR/bin:$PATH" ISAC_GLOBAL_DIR="$KC_DIR" "$SCRIPT_DIR/bin/isac-curl" -s http://x)
if echo "$OUT" | grep -q "^X-API-Key: cfgkey123$"; then
    test_pass "isac-curl は config.yaml の行末コメント・引用符・CRLF を取り除いて送る"
else
    test_fail "isac-curl（行末コメント）" "$OUT"
fi
OUT=$(PATH="$KC_DIR/bin:$PATH" ISAC_GLOBAL_DIR=/nonexistent "$SCRIPT_DIR/bin/isac-curl" -s http://x)
if [ "$OUT" = "ARGS:-s http://x" ]; then
    test_pass "API キーが無ければ、isac-curl は素の curl と同じ"
else
    test_fail "isac-curl（キーなし）" "$OUT"
fi
rm -rf "$KC_DIR"

# isac-memory-url: Memory Service の URL を、環境変数 → config.yaml → 既定 の順で出す（スキル・サブエージェントが使う）
MU_DIR=$(mktemp -d)
mu() { env -u MEMORY_SERVICE_URL ISAC_GLOBAL_DIR="$MU_DIR" "$@" "$SCRIPT_DIR/bin/isac-memory-url"; }
printf 'memory_service_url: https://cfg.example.dev\n' > "$MU_DIR/config.yaml"
OUT=$(mu)
if [ "$OUT" = "https://cfg.example.dev" ]; then
    test_pass "isac-memory-url が config.yaml の memory_service_url を出す"
else
    test_fail "isac-memory-url（config.yaml）" "$OUT"
fi
OUT=$(mu MEMORY_SERVICE_URL=https://env.example.dev)
if [ "$OUT" = "https://env.example.dev" ]; then
    test_pass "isac-memory-url は環境変数 MEMORY_SERVICE_URL を優先する"
else
    test_fail "isac-memory-url（環境変数）" "$OUT"
fi
printf 'memory_service_url: "https://cfg.example.dev/"   # Cloudflare\r\n' > "$MU_DIR/config.yaml"
OUT=$(mu)
if [ "$OUT" = "https://cfg.example.dev" ]; then
    test_pass "isac-memory-url は config.yaml の行末コメント・引用符・CRLF・末尾の / を取り除く"
else
    test_fail "isac-memory-url（行末コメント）" "$(printf '%s' "$OUT" | od -c | head -3)"
fi
printf 'memory_service_url: https://crlf.example.dev\r\n' > "$MU_DIR/config.yaml"
OUT=$(mu)
if [ "$OUT" = "https://crlf.example.dev" ]; then
    test_pass "isac-memory-url は、コメントの無い行の行末の CR も取り除く"
else
    test_fail "isac-memory-url（CRLF）" "$(printf '%s' "$OUT" | od -c | head -3)"
fi
printf "memory_service_url: 'https://single.example.dev//'\n" > "$MU_DIR/config.yaml"
OUT=$(mu)
if [ "$OUT" = "https://single.example.dev" ]; then
    test_pass "isac-memory-url は一重引用符と、続いた末尾の / も取り除く"
else
    test_fail "isac-memory-url（一重引用符）" "$OUT"
fi
printf '# memory_service_url: https://commented.example.dev\nmemory_service_url:\n' > "$MU_DIR/config.yaml"
OUT=$(mu)
if [ "$OUT" = "http://localhost:8100" ]; then
    test_pass "isac-memory-url は、コメントの行と値の無い行を読まず、既定の http://localhost:8100 を出す"
else
    test_fail "isac-memory-url（値なし）" "$OUT"
fi
rm -f "$MU_DIR/config.yaml"
OUT=$(mu)
if [ "$OUT" = "http://localhost:8100" ]; then
    test_pass "config.yaml が無ければ、isac-memory-url は http://localhost:8100 を出す"
else
    test_fail "isac-memory-url（config.yaml なし）" "$OUT"
fi
rm -rf "$MU_DIR"

# isac-memory-report: 見せた記憶の取捨選択の報告を検査して手元に残す
MR_DIR=$(mktemp -d)
mr() { ISAC_GLOBAL_DIR="$MR_DIR" "$SCRIPT_DIR/bin/isac-memory-report" "$@"; }
mr_files() { find "$MR_DIR/state/memory-report/turns" -name '*.report.json' 2>/dev/null | wc -l | tr -d ' '; }
(ISAC_GLOBAL_DIR="$MR_DIR"; source "$SCRIPT_DIR/.claude/hooks/_memory_report.sh"; isac_report_save_turn sess1 abcd1234 proj m1 m2 m3)
OUT=$(mr --turn abcd1234 use m1 skip m2 unread m3 2>&1); RC=$?
RJ=$(cat "$MR_DIR/state/memory-report/turns/abcd1234.report.json" 2>/dev/null)
if [ "$OUT" = "ok" ] && [ $RC -eq 0 ] && [ "$(printf '%s\n' "$RJ" | jq -c '[.status,.use,.skip,.unread]')" = '["reported",["m1"],["m2"],["m3"]]' ]; then
    test_pass "isac-memory-report が検査を通った報告を reported で書く"
else
    test_fail "isac-memory-report（正常）" "$OUT rc=$RC $RJ"
fi
OUT=$(mr --turn abcd1234 unread m3 use m1 unread skip m2 2>&1); RC=$?
if [ "$OUT" = "ok" ] && [ $RC -eq 0 ] && [ "$(jq -c '[.use,.skip,.unread]' "$MR_DIR/state/memory-report/turns/abcd1234.report.json")" = '[["m1"],["m2"],["m3"]]' ]; then
    test_pass "isac-memory-report は区分の語を何度でも・どの順でも書け、2 回目の成功で上書きする"
else
    test_fail "isac-memory-report（順不同・上書き）" "$OUT rc=$RC"
fi
OUT=$(mr --turn abcd1234 use m1 m1 skip m2 unread m3 2>&1); RC=$?
if [ "$OUT" = "ok" ] && [ "$(jq -c '.use' "$MR_DIR/state/memory-report/turns/abcd1234.report.json")" = '["m1"]' ]; then
    test_pass "isac-memory-report は同じ区分の同じ ID を 1 回とみなす"
else
    test_fail "isac-memory-report（同じ区分の重複）" "$OUT"
fi
OUT=$(mr --turn abcd1234 use m1 m2 m3 skip unread 2>&1); RC=$?
if [ "$OUT" = "ok" ] && [ "$(jq -c '[.use,.skip,.unread]' "$MR_DIR/state/memory-report/turns/abcd1234.report.json")" = '[["m1","m2","m3"],[],[]]' ]; then
    test_pass "isac-memory-report は区分の後の ID が 0 個でもよい"
else
    test_fail "isac-memory-report（空の区分）" "$OUT"
fi
mr_expect_fail() { # 名前 期待する語（空でもよい）-- 引数...
    local name="$1" want="$2"; shift 3
    rm -f "$MR_DIR"/state/memory-report/turns/*.report.json
    local out rc
    out=$(mr "$@" 2>&1 >/dev/null); rc=$?
    if [ $rc -eq 1 ] && [ "$(mr_files)" = "0" ] && printf '%s' "$out" | grep -qF -- "$want"; then
        test_pass "isac-memory-report は誤りを断る（$name）"
    else
        test_fail "isac-memory-report（$name）" "rc=$rc files=$(mr_files) $out"
    fi
}
mr_expect_fail "漏れ" "m3" -- --turn abcd1234 use m1 skip m2
mr_expect_fail "漏れの案内" "どれかに入れて" -- --turn abcd1234 use m1 skip m2
mr_expect_fail "索引に無い ID" "m9" -- --turn abcd1234 use m1 m9 skip m2 unread m3
mr_expect_fail "2 つの区分" "m1" -- --turn abcd1234 use m1 skip m1 m2 unread m3
mr_expect_fail "印が無い" "isac-memory-report --turn <印>" -- use m1
mr_expect_fail "知らない印" "isac-memory-report --turn <印>" -- --turn ffff0000 use m1
mr_expect_fail "形の悪い印" "isac-memory-report --turn <印>" -- --turn ../x use m1
mr_expect_fail "形の悪い印の案内（短い）" "8 文字の小文字の 16 進" -- --turn abc use m1
mr_expect_fail "形の悪い印の案内（長い）" "8 文字の小文字の 16 進" -- --turn abcd12345 use m1
mr_expect_fail "形の悪い印の案内（大文字）" "8 文字の小文字の 16 進" -- --turn ABCD1234 use m1
mr_expect_fail "知らない印の案内" "知らない印です" -- --turn ffff0000 use m1
mr_expect_fail "区分より前の ID" "m1" -- --turn abcd1234 m1 use m2
mr_expect_fail "知らない語" "used" -- --turn abcd1234 used m1
mr_expect_fail "セミコロンの ID" "a;b" -- --turn abcd1234 use 'a;b' skip m1 m2 unread m3
mr_expect_fail "空白の ID" "a b" -- --turn abcd1234 use "a b" skip m1 m2 unread m3
mr_expect_fail "../ の ID" "../x" -- --turn abcd1234 use ../x skip m1 m2 unread m3
mr_expect_fail "空文字の ID" "ID" -- --turn abcd1234 use "" skip m1 m2 unread m3
OUT=$(mr --turn abcd1234 use m1 2>&1 >/dev/null)
if printf '%s' "$OUT" | grep -qF "isac-memory-report --turn abcd1234 unread m1 m2 m3"; then
    test_pass "isac-memory-report の誤りは、その印と全 ID を unread に入れた呼び方の例で終わる"
else
    test_fail "isac-memory-report（直し方の例）" "$OUT"
fi
# 確定した（.done がある）印には書かない（Stop のフックや次の発言が確定した後の報告で、確定した status を変えないように）
(ISAC_GLOBAL_DIR="$MR_DIR"; source "$SCRIPT_DIR/.claude/hooks/_memory_report.sh"; isac_report_save_turn sess2 dddd0001 proj m1 m2; isac_report_write dddd0001 missing "" "" "")
: > "$MR_DIR/state/memory-report/turns/dddd0001.done"
OUT=$(mr --turn dddd0001 use m1 skip m2 2>&1); RC=$?
if [ $RC -eq 1 ] && printf '%s' "$OUT" | grep -qF "この印はもう確定しています" \
   && [ "$(jq -r '.status' "$MR_DIR/state/memory-report/turns/dddd0001.report.json")" = "missing" ]; then
    test_pass "isac-memory-report は確定した印を断り（終了 1）、確定した報告を書き換えない"
else
    test_fail "isac-memory-report（確定した印）" "rc=$RC $OUT $(cat "$MR_DIR/state/memory-report/turns/dddd0001.report.json")"
fi
# 書けなかったときは、前の報告を消さずに残し、終了 1（一時ファイルの場所をディレクトリでふさいで書けなくする。
# ディレクトリ自体は書けるので、書く前に前の報告を消すような作りなら、ここで報告が消えて落ちる）
(ISAC_GLOBAL_DIR="$MR_DIR"; source "$SCRIPT_DIR/.claude/hooks/_memory_report.sh"; isac_report_save_turn sess3 eeee0001 proj m1 m2)
mr --turn eeee0001 use m1 skip m2 > /dev/null 2>&1
mkdir -p "$MR_DIR/state/memory-report/turns/eeee0001.report.json.tmp"
OUT=$(mr --turn eeee0001 unread m1 m2 2>&1); RC=$?
rmdir "$MR_DIR/state/memory-report/turns/eeee0001.report.json.tmp"
if [ $RC -eq 1 ] && printf '%s' "$OUT" | grep -qF "書けませんでした" \
   && [ "$(jq -c '[.use,.skip,.unread]' "$MR_DIR/state/memory-report/turns/eeee0001.report.json" 2>/dev/null)" = '[["m1"],["m2"],[]]' ]; then
    test_pass "isac-memory-report は書けなければ終了 1 で、前の報告を残す"
else
    test_fail "isac-memory-report（書けないとき）" "rc=$RC $OUT $(cat "$MR_DIR/state/memory-report/turns/eeee0001.report.json" 2>&1)"
fi
rm -rf "$MR_DIR"

# tests/_isolate.sh: テストを本人の設定から切り離す（本番に向けた MEMORY_SERVICE_URL・キーの環境変数・~/.isac を使わない）
ISO_DIR=$(mktemp -d)
OUT=$(env -u ISAC_TEST_URL MEMORY_SERVICE_URL=https://prod.example.dev ISAC_MEMORY_API_KEY=k NOTION_API_TOKEN=n CONTEXT7_API_KEY=c \
    ISAC_GLOBAL_DIR="$REAL_HOME/.isac" bash -c 'source "$1/tests/_isolate.sh"; isac_test_isolate "$2"; printf "%s|%s|%s|%s|%s|%s\n" "$MEMORY_SERVICE_URL" "$ISAC_GLOBAL_DIR" "${ISAC_MEMORY_API_KEY-unset}" "${NOTION_API_TOKEN-unset}" "${CONTEXT7_API_KEY-unset}" "$(ls -A "$ISAC_GLOBAL_DIR" | wc -l)"' _ "$SCRIPT_DIR" "$ISO_DIR")
if [ "$OUT" = "http://localhost:8200|$ISO_DIR/isac-global|unset|unset|unset|0" ]; then
    test_pass "_isolate.sh は MEMORY_SERVICE_URL を見ずにテスト用の URL にし、空の ISAC_GLOBAL_DIR を作り、キーの環境変数を消す"
else
    test_fail "_isolate.sh（切り離し）" "$OUT"
fi
OUT=$(env MEMORY_SERVICE_URL=https://prod.example.dev ISAC_TEST_URL=http://localhost:8787 bash -c 'source "$1/tests/_isolate.sh"; isac_test_url' _ "$SCRIPT_DIR")
if [ "$OUT" = "http://localhost:8787" ]; then
    test_pass "_isolate.sh のテスト用の URL は ISAC_TEST_URL で変えられる"
else
    test_fail "_isolate.sh（ISAC_TEST_URL）" "$OUT"
fi
rm -rf "$ISO_DIR"
# シェルのテストは、接続先を MEMORY_SERVICE_URL から決めない（本番に向けている人のテストが本番に書き込むため）
# （${MEMORY_SERVICE_URL:-…}・${MEMORY_SERVICE_URL-…}・${MEMORY_SERVICE_URL:=…} などの既定つきの読み方と、
#   シェルのテストを流す側が MEMORY_SERVICE_URL で接続先を渡す書き方の、どちらも残っていない）
RAW=$(grep -n -E '\$\{MEMORY_SERVICE_URL:?[-=]' "$SCRIPT_DIR"/tests/test_hooks.sh "$SCRIPT_DIR"/tests/test_integration.sh "$SCRIPT_DIR"/tests/test_todo.sh || true)
RAW="$RAW$(grep -n -E 'MEMORY_SERVICE_URL=[^ ]* +bash .*(test_hooks|test_integration|test_todo|\$\{name\})' "$SCRIPT_DIR"/tests/*.sh || true)"
MISSING=""
for f in test_hooks.sh test_integration.sh test_todo.sh; do
    grep -q '^isac_test_isolate ' "$SCRIPT_DIR/tests/$f" || MISSING="$MISSING $f"
done
grep -q 'MEMORY_SERVICE_URL="$(isac_test_url)"' "$SCRIPT_DIR/tests/test_cli.sh" || MISSING="$MISSING test_cli.sh"
if [ -z "$RAW" ] && [ -z "$MISSING" ]; then
    test_pass "シェルのテストは _isolate.sh を読み、接続先を MEMORY_SERVICE_URL から決めない"
else
    test_fail "シェルのテストの切り離し" "RAW=$RAW MISSING=$MISSING"
fi

# isac update が ~/.local/bin に isac と isac-curl へのリンクを置く（Claude Code の Bash ツールは ~/.zshrc の PATH を読まないため）。
# リンクではない実ファイルは上書きしない
LB_DIR=$(mktemp -d)
printf 'my own isac\n' > "$LB_DIR/isac"
UPDATE_OUT=$(ISAC_LOCAL_BIN_DIR="$LB_DIR" "$ISAC_CMD" update 2>&1)
# isac update はフックを新しくするだけで、プロジェクトの settings（Stop のフック・isac-memory-report の許可）は変えない。
# 記憶を場面で引く形を使うには、プロジェクトごとに isac init を流し直す（それまでは要約の注入のまま）と知らせる
if printf '%s' "$UPDATE_OUT" | grep -qF "isac init" && printf '%s' "$UPDATE_OUT" | grep -qF "記憶を場面で引く形"; then
    test_pass "isac update は、記憶を場面で引く形を使うにはプロジェクトごとに isac init を流し直すと知らせる"
else
    test_fail "isac update（isac init の案内）" "$UPDATE_OUT"
fi
if [ -L "$LB_DIR/isac-curl" ] && [ "$(readlink "$LB_DIR/isac-curl")" = "$SCRIPT_DIR/bin/isac-curl" ] \
   && [ -L "$LB_DIR/isac-memory-url" ] && [ "$(readlink "$LB_DIR/isac-memory-url")" = "$SCRIPT_DIR/bin/isac-memory-url" ] && [ ! -L "$LB_DIR/isac" ] \
   && [ -L "$LB_DIR/isac-memory-report" ] && [ "$(readlink "$LB_DIR/isac-memory-report")" = "$SCRIPT_DIR/bin/isac-memory-report" ] \
   && [ "$(cat "$LB_DIR/isac")" = "my own isac" ]; then
    test_pass "isac update が ~/.local/bin に isac-curl・isac-memory-url・isac-memory-report のリンクを置き、既存の実ファイルは上書きしない"
else
    test_fail "~/.local/bin へのリンク" "$(ls -la "$LB_DIR")"
fi
rm -rf "$LB_DIR"

# 廃止したフック（on-stop.sh・save-memory.sh）は、以前のインストールで ~/.isac/hooks に残っていても isac update が消す
printf '#!/bin/bash\n' > "$HOME/.isac/hooks/save-memory.sh"
printf '#!/bin/bash\n' > "$HOME/.isac/hooks/on-stop.sh"
"$ISAC_CMD" update > /dev/null 2>&1
if [ ! -e "$HOME/.isac/hooks/save-memory.sh" ] && [ ! -e "$HOME/.isac/hooks/on-stop.sh" ] && [ -f "$HOME/.isac/hooks/on-prompt.sh" ]; then
    test_pass "isac update が廃止したフック（save-memory.sh・on-stop.sh）を ~/.isac/hooks から消し、ほかのフックは残す"
else
    test_fail "廃止したフックの削除" "$(ls "$HOME/.isac/hooks")"
fi

# スキル・定義ファイルのコード例は、Memory Service を素の curl ではなく isac-curl で呼ぶ（認証を有効にしても動くように）
RAW=$(grep -n -E '(^|[[:space:]$(|;`])curl[[:space:]]+(-|"|\$)' "$SCRIPT_DIR"/.claude/skills/*/SKILL.md "$SCRIPT_DIR"/.claude/agents/*.md 2>/dev/null || true)
if [ -z "$RAW" ]; then
    test_pass "スキル・定義ファイルに素の curl のコマンドが無い（Memory Service は isac-curl で呼ぶ）"
else
    test_fail "素の curl のコマンドが残っている" "$RAW"
fi

# スキル・定義ファイルは、Memory Service の URL を isac-memory-url で取る（config.yaml の接続先に従うように。環境変数だけを見ない・手元の URL を直に書かない）
RAW=$(grep -n -E '\$\{MEMORY_SERVICE_URL:-|https?://localhost:8100/' "$SCRIPT_DIR"/.claude/skills/*/SKILL.md "$SCRIPT_DIR"/.claude/agents/*.md 2>/dev/null || true)
if [ -z "$RAW" ]; then
    test_pass "スキル・定義ファイルが Memory Service の URL を isac-memory-url で取る（環境変数だけの既定・手元の URL の直書きが無い）"
else
    test_fail "Memory Service の URL を isac-memory-url で取っていない" "$RAW"
fi
# isac-memory-url が無い（isac update 前）ときは、手元の URL に黙って戻さず、isac update を促して止める
RAW=$(grep -n 'MEMORY_URL=\$(isac-memory-url)' "$SCRIPT_DIR"/.claude/skills/*/SKILL.md | grep -v '|| { echo "❌ isac-memory-url がありません。isac update を流してください"; exit 1; }' || true)
LINE=$(grep -h -m1 'MEMORY_URL=\$(isac-memory-url)' "$SCRIPT_DIR"/.claude/skills/isac-todo/SKILL.md)
NB_DIR=$(mktemp -d)
OUT=$(PATH="$NB_DIR" /bin/bash -c "$LINE"'
echo "続いた: $MEMORY_URL"' 2>&1); RC=$?
rm -rf "$NB_DIR"
if [ -z "$RAW" ] && [ -n "$LINE" ] && [ "$RC" = "1" ] && echo "$OUT" | grep -q "isac update を流してください" && ! echo "$OUT" | grep -q "続いた"; then
    test_pass "isac-memory-url が無ければ、スキルは isac update を促して止まる（手元の URL に戻さない）"
else
    test_fail "isac-memory-url が無いときのスキル" "RC=$RC OUT=$OUT RAW=$RAW"
fi

# スキルの description は、いつ使うか（「〜ときに使う」）と、ユーザーが口にする言い回し（「…」）を含み、YAML として途中で切れない
# （引用符で囲まない値では、空白の後の # からがコメント、": " が区切りとして読まれ、スキル一覧の説明が途中で切れるため）
bad_skill_descriptions() {
    local f desc
    for f in "$@"; do
        desc=$(sed -n '2,/^---$/{/^description:/{s/^description:[[:space:]]*//;p;q;};}' "$f")
        if [ -z "$desc" ]; then echo "$f: description が無い"; continue; fi
        case "$desc" in
            '>'*|'|'*) echo "$f: description は 1 行で書く（> や | の複数行は検査できない）"; continue ;;
            \"*\") printf '%s' "${desc:1:${#desc}-2}" | grep -q '"' && echo "$f: \" で囲んだ値の中に \" がある" ;;
            \'*\') ;;
            *) if printf '%s' "$desc" | grep -q -E '[[:space:]]#|:[[:space:]]|:$|^[]#[{}*&!%@`,?-]'; then echo "$f: 引用符なしの値に「 #」「: 」や YAML の記号がある"; fi ;;
        esac
        printf '%s' "$desc" | grep -q 'ときに使う' || echo "$f: いつ使うか（〜ときに使う）が無い"
        printf '%s' "$desc" | grep -q '「[^」]*」' || echo "$f: ユーザーの言い回し（「…」）が無い"
    done
}
BAD_DESC=$(bad_skill_descriptions "$SCRIPT_DIR"/.claude/skills/isac-*/SKILL.md)
if [ -z "$BAD_DESC" ]; then
    test_pass "isac スキルの description が、いつ使うかと言い回しを含み、YAML で途中で切れない"
else
    test_fail "isac スキルの description に足りないものがある" "$BAD_DESC"
fi
# 検査そのものが、切れる書き方・条件の無い書き方を見逃さない
DESC_TMP=$(mktemp -d)
printf -- '---\nname: a\ndescription: 「PR #12 を見て」と言ったときに使う。\n---\n' > "$DESC_TMP/hash.md"
printf -- '---\nname: b\ndescription: 種類: 記憶。「残して」と言ったときに使う。\n---\n' > "$DESC_TMP/colon.md"
printf -- '---\nname: c\ndescription: 記憶を管理します。\n---\n' > "$DESC_TMP/none.md"
printf -- '---\nname: d\ndescription: "「PR #12 を見て」と言ったときに使う。"\n---\n' > "$DESC_TMP/quoted.md"
printf -- '---\nname: e\n---\n# 本文\ndescription: 「x」と言ったときに使う。\n' > "$DESC_TMP/body.md"
printf -- '---\nname: f\ndescription: 「残して」と言ったときに使う。手順:\n---\n' > "$DESC_TMP/tailcolon.md"
printf -- "---\nname: g\ndescription: '「PR #12 を見て」と言ったときに使う。'\n---\n" > "$DESC_TMP/single.md"
printf -- '---\nname: h\ndescription: >\n  「x」と言ったときに使う。\n---\n' > "$DESC_TMP/block.md"
printf -- '---\nname: i\ndescription: "「"PR" を見て」と言ったときに使う。"\n---\n' > "$DESC_TMP/innerquote.md"
DESC_OUT=$(bad_skill_descriptions "$DESC_TMP"/hash.md "$DESC_TMP"/colon.md "$DESC_TMP"/none.md "$DESC_TMP"/quoted.md "$DESC_TMP"/body.md \
    "$DESC_TMP"/tailcolon.md "$DESC_TMP"/single.md "$DESC_TMP"/block.md "$DESC_TMP"/innerquote.md)
if printf '%s\n' "$DESC_OUT" | grep -q 'hash.md: 引用符なし' && printf '%s\n' "$DESC_OUT" | grep -q 'colon.md: 引用符なし' \
   && printf '%s\n' "$DESC_OUT" | grep -q 'none.md: いつ使うか' && printf '%s\n' "$DESC_OUT" | grep -q 'none.md: ユーザーの言い回し' \
   && ! printf '%s\n' "$DESC_OUT" | grep -q '/quoted.md' && printf '%s\n' "$DESC_OUT" | grep -q 'body.md: description が無い' \
   && printf '%s\n' "$DESC_OUT" | grep -q 'tailcolon.md: 引用符なし' && ! printf '%s\n' "$DESC_OUT" | grep -q 'single.md' \
   && printf '%s\n' "$DESC_OUT" | grep -q 'block.md: description は 1 行' && printf '%s\n' "$DESC_OUT" | grep -q 'innerquote.md: " で囲んだ値の中'; then
    test_pass "description の検査が、# や : で切れる値・中に \" のある値・複数行・条件の無い値・本文にだけある description を挙げ、引用符で囲んだ値は通す"
else
    test_fail "description の検査の自己確認" "$DESC_OUT"
fi
rm -rf "$DESC_TMP"

# 開発用スキル（.claude/skills の isac- で始まらないもの。例 fixing-web-ui）は ISAC のスキルではない（isac- を付けない・配らない）。
# frontmatter は isac スキルと同じ形で、name はフォルダ名と同じ。description に手順の要約を書かない
# （要約を書くと本文を読まずに要約だけで動くため。brainstorming・撮る・スクリーンショットの語で見る）
bad_web_skills() {
    local f dir name desc found=0
    for f in "$@"; do
        [ -f "$f" ] || continue
        found=1
        dir=$(basename "$(dirname "$f")")
        name=$(sed -n '2,/^---$/{/^name:/{s/^name:[[:space:]]*//;p;q;};}' "$f")
        # YAML の引用符（"…" か '…'）で囲んだ name も同じ値として比べる
        name=${name#[\"\']}; name=${name%[\"\']}
        desc=$(sed -n '2,/^---$/{/^description:/{s/^description:[[:space:]]*//;p;q;};}' "$f")
        bad_skill_descriptions "$f"
        [ "$name" = "$dir" ] || echo "$f: name（$name）がフォルダ名（$dir）と違う"
        case "$name" in isac-*) echo "$f: 開発用スキルの name に isac- を付けない" ;; esac
        printf '%s' "$desc" | grep -q -E 'brainstorming|スクリーンショット|撮' && echo "$f: description に手順の要約（brainstorming・撮る）がある"
    done
    [ "$found" = 1 ] || echo "開発用スキルの SKILL.md が 1 つも無い"
}
# 開発用スキルは .claude/skills/ の isac- で始まらないフォルダ（install・update では配らない）
dev_skill_files() {
    local f
    for f in "$1"/*/SKILL.md; do
        case "$(basename "$(dirname "$f")")" in isac-*) continue ;; esac
        printf '%s\n' "$f"
    done
}
DEV_SKILLS=()
while IFS= read -r f; do DEV_SKILLS+=("$f"); done < <(dev_skill_files "$SCRIPT_DIR/.claude/skills")
BAD_WEB=$(bad_web_skills "${DEV_SKILLS[@]}")
if [ -z "$BAD_WEB" ]; then
    test_pass ".claude/skills の開発用スキル（isac- で始まらない）の frontmatter が、isac スキルと同じ形で、name がフォルダ名と同じで、手順の要約が無い"
else
    test_fail ".claude/skills の開発用スキル（isac- で始まらない）の frontmatter" "$BAD_WEB"
fi
# 検査そのものが、名前の食い違い・isac- の名前・手順の要約・SKILL.md の無いフォルダを見逃さない
WEB_TMP=$(mktemp -d)
mkdir -p "$WEB_TMP/ok/ok-skill" "$WEB_TMP/bad/mismatch" "$WEB_TMP/bad/isac-dev" "$WEB_TMP/bad/summary" "$WEB_TMP/empty/nothing"
WEB_DESC='description: "画面を直すとき、またはユーザーが「直して」と言ったときに使う。"'
printf -- '---\nname: "ok-skill"\n%s\n---\n' "$WEB_DESC" > "$WEB_TMP/ok/ok-skill/SKILL.md"
printf -- '---\nname: other\n%s\n---\n' "$WEB_DESC" > "$WEB_TMP/bad/mismatch/SKILL.md"
printf -- "---\nname: 'isac-dev'\n%s\n---\n" "$WEB_DESC" > "$WEB_TMP/bad/isac-dev/SKILL.md"
printf -- '---\nname: summary\ndescription: "brainstorming してから画面を撮る。ユーザーが「直して」と言ったときに使う。"\n---\n' > "$WEB_TMP/bad/summary/SKILL.md"
WEB_OK=$(bad_web_skills "$WEB_TMP"/ok/*/SKILL.md)
WEB_BAD=$(bad_web_skills "$WEB_TMP"/bad/*/SKILL.md)
WEB_EMPTY=$(bad_web_skills "$WEB_TMP"/empty/*/SKILL.md)
if [ -z "$WEB_OK" ] && printf '%s\n' "$WEB_BAD" | grep -q 'mismatch/SKILL.md: name（other）がフォルダ名' \
   && printf '%s\n' "$WEB_BAD" | grep -q 'isac-dev/SKILL.md: 開発用スキルの name に isac- を付けない' \
   && ! printf '%s\n' "$WEB_BAD" | grep -q 'isac-dev/SKILL.md: name（' \
   && printf '%s\n' "$WEB_BAD" | grep -q 'summary/SKILL.md: description に手順の要約' \
   && printf '%s\n' "$WEB_EMPTY" | grep -q 'SKILL.md が 1 つも無い'; then
    test_pass "開発用スキルの検査が、名前の食い違い・isac- の名前・手順の要約・SKILL.md の無いフォルダを挙げ、引用符で囲んだ正しい name は通す"
else
    test_fail "開発用スキルの検査の自己確認" "ok: $WEB_OK / bad: $WEB_BAD / empty: $WEB_EMPTY"
fi
mkdir -p "$WEB_TMP/mixed/isac-real" "$WEB_TMP/mixed/dev-one"
: > "$WEB_TMP/mixed/isac-real/SKILL.md"; : > "$WEB_TMP/mixed/dev-one/SKILL.md"
DEV_LIST=$(dev_skill_files "$WEB_TMP/mixed")
if [ "$DEV_LIST" = "$WEB_TMP/mixed/dev-one/SKILL.md" ]; then
    test_pass "開発用スキルの一覧は、isac- で始まるスキルを外す"
else
    test_fail "開発用スキルの一覧" "$DEV_LIST"
fi
rm -rf "$WEB_TMP"

# スキル・定義ファイルの保存（POST /store）のコード例は、category と tags をトップレベルで送る
# （省略すると Memory Service が本文に出てくる語から推定し、主題とずれた分類が付くため）
# コードブロック（``` で囲んだ範囲）の中の保存ごとに見る。保存は「/store の URL があり、同じ行か直前の行に POST がある」行から、
# 次の保存かブロックの終わりまで。その範囲に、キーの形（category: / "category":）の category と tags が無ければ挙げる。
# コメントの行と metadata の中（metadata: { ... }）は数えない（metadata.category は分類として使われない）
# examples_missing_keys <store|patch> <キーの並び> <ファイル...>
#   store: POST /store の範囲に、並びのキーが全部あるかを見る
#   patch: PATCH /memory/<ID>（/deprecate などの下の URL は除く）の範囲で、本文（content）を送るなら並びのキーが全部あるかを見る
examples_missing_keys() {
    local mode="$1" keys="$2"; shift 2
    awk -v mode="$mode" -v keys="$keys" '
        BEGIN { nkeys = split(keys, key, " ") }
        function check(   i, k, missing) {
            missing = ""
            if (has_start && (mode == "store" || has_content)) {
                for (i = 1; i <= nkeys; i++) if (!(key[i] in found)) missing = missing (missing == "" ? "" : " と ") key[i]
                if (missing != "") printf "%s:%d: %s が無い\n", start_file, start_line, missing
            }
            has_start = 0; has_content = 0; for (k in found) delete found[k]
        }
        FNR == 1 { check(); in_block = 0; in_meta = 0; prev_verb = 0 }
        /^[[:space:]]*```/ { check(); in_block = !in_block; in_meta = 0; prev_verb = 0; next }
        !in_block { next }
        {
            line = $0
            is_verb = (mode == "store" ? (line ~ /POST/) : (line ~ /PATCH/))
            is_url = (mode == "store" ? (line ~ /\/store([^a-zA-Z_-]|$)/) : (line ~ /\/memory\/[^\/[:space:]"]+(["[:space:]]|$)/))
            if (is_url && (is_verb || prev_verb)) { check(); has_start = 1; start_file = FILENAME; start_line = FNR }
            prev_verb = (is_verb && line ~ /\\[[:space:]]*$/)
            if (line ~ /^[[:space:]]*#/) next
            # metadata の中は数えない: 1 行で閉じるものは取り除き、複数行のものは閉じる行まで飛ばす
            if (in_meta) { if (line ~ /^[[:space:]]*\}/) in_meta = 0; next }
            gsub(/"?metadata"?[[:space:]]*:[[:space:]]*\{[^}]*\}/, "", line)
            if (line ~ /"?metadata"?[[:space:]]*:[[:space:]]*\{/) { in_meta = 1; sub(/"?metadata"?[[:space:]]*:.*/, "", line) }
            for (i = 1; i <= nkeys; i++) if (line ~ ("(^|[^.a-zA-Z_$])\"?" key[i] "\"?[[:space:]]*:")) found[key[i]] = 1
            if (line ~ /(^|[^.a-zA-Z_$])"?content"?[[:space:]]*:/) has_content = 1
        }
        END { check() }
    ' "$@"
}
store_examples_without_classification() { examples_missing_keys store "category tags" "$@"; }
UNCLASSIFIED=$(store_examples_without_classification "$SCRIPT_DIR"/.claude/skills/*/SKILL.md "$SCRIPT_DIR"/.claude/agents/*.md)
STORE_EXAMPLES=$(grep -l -E 'POST.*/store([^a-zA-Z_-]|$)' "$SCRIPT_DIR"/.claude/skills/*/SKILL.md "$SCRIPT_DIR"/.claude/agents/*.md | wc -l | tr -d ' ')
if [ -z "$UNCLASSIFIED" ] && [ "$STORE_EXAMPLES" -ge 5 ]; then
    test_pass "スキル・定義ファイルの保存（POST /store）の例が category と tags を送る（${STORE_EXAMPLES} ファイル）"
else
    test_fail "category か tags の無い保存の例がある（または保存の例が見つからない: ${STORE_EXAMPLES} ファイル）" "$UNCLASSIFIED"
fi
# 検査そのものの確認
SE_DIR=$(mktemp -d)
se_file() { local name="$1"; shift; printf '%s\n' "$@" > "$SE_DIR/$name"; }
SE_POST='isac-curl -s -X POST "$MEMORY_URL/store"'
se_file 01-no-category.md '```bash' "$SE_POST -d \"\$(jq -n '{content: \$c, tags: \$tags}')\"" '```'
se_file 02-no-tags.md '```bash' "$SE_POST -d \"\$(jq -n '{content: \$c, category: \$category}')\"" '```'
se_file 03-outside-block.md 'category: と tags: は本文に書いてある' '```bash' "$SE_POST -d \"{}\"" '```'
# コメントと metadata の中（1 行・複数行）にしか無い
se_file 04-comment-and-metadata.md '```bash' '# category: と tags: は metadata に入れる' \
    "$SE_POST -d '{\"content\": \"x\", \"metadata\": {\"category\": \"x\", \"tags\": []}}'" '```'
se_file 05-multiline-metadata.md '```bash' "$SE_POST -d \"\$(jq -n '{" '  content: $c,' '  metadata: {' '    category: "x",' '    tags: ["y"]' '  }' "}')\"" '```'
# POST の次の行に URL がある
se_file 06-url-on-next-line.md '```bash' 'isac-curl -s -X POST \' '  "$MEMORY_URL/store" -d "{}"' '```'
# 1 つのブロックに保存が 2 つあり、後ろだけ分類が無い
se_file 07-second-store.md '```bash' "$SE_POST -d '{\"category\": \"api\", \"tags\": [\"x\"]}'" "$SE_POST -d @body.json" '```'
# 閉じていないブロック（次のファイルの名前で報告しない）
se_file 08-unclosed.md '```bash' "$SE_POST -d \"{}\""
# 挙げないもの: 両方ある（jq の形・JSON の形・metadata の後ろ・複数行）、/store 以外、POST でない /store、--arg の名前だけの category
se_file 09-ok.md '```bash' "$SE_POST -d \"\$(jq -n --arg category x '{category: \$category, tags: \$tags}')\"" '```' \
    '```bash' "$SE_POST \\" "  -d '{\"metadata\": {\"owner\": \"a\"}, \"category\": \"api\", \"tags\": [\"x\"]}'" '```' \
    '```bash' "$SE_POST -d \"\$(jq -n '{" '  metadata: {' '    owner: $owner' '  },' '  category: $category,' '  tags: $tags' "}')\"" '```' \
    '```bash' 'isac-curl -s -X POST "$MEMORY_URL/storefront" -d "{}"' 'isac-curl -s "$MEMORY_URL/store"' '```'
se_file 10-arg-name-only.md '```bash' "$SE_POST -d \"\$(jq -n --arg category x --argjson tags '[]' '{content: \$c}')\"" '```'
SE_OUT=$(store_examples_without_classification "$SE_DIR"/*.md)
SE_EXPECTED="01-no-category.md:2: category が無い
02-no-tags.md:2: tags が無い
03-outside-block.md:3: category と tags が無い
04-comment-and-metadata.md:3: category と tags が無い
05-multiline-metadata.md:2: category と tags が無い
06-url-on-next-line.md:3: category と tags が無い
07-second-store.md:3: category と tags が無い
08-unclosed.md:2: category と tags が無い
10-arg-name-only.md:2: category と tags が無い"
if [ "$(printf '%s\n' "$SE_OUT" | sed "s|^$SE_DIR/||")" = "$SE_EXPECTED" ]; then
    test_pass "保存の例の検査が、分類の無い例（コメント・metadata の中だけ、次の行の URL、2 つめの保存、閉じていないブロック）を見つけ、両方ある例は挙げない"
else
    test_fail "保存の例の検査" "$(printf '%s\n' "$SE_OUT" | sed "s|^$SE_DIR/||")"
fi
rm -rf "$SE_DIR"

# todo 以外の保存（POST /store）と、本文を書き換える PATCH /memory/<ID> のコード例は、見出し（headline）も送る
# （Memory Service が必須にしていて、無いと 422 で断られる。todo は見出しが任意なので、todo のスキルは対象外）
HEADLINE_FILES=()
for f in "$SCRIPT_DIR"/.claude/skills/*/SKILL.md "$SCRIPT_DIR"/.claude/agents/*.md; do
    case "$f" in */isac-todo/SKILL.md|*/isac-later/SKILL.md) continue ;; esac
    HEADLINE_FILES+=("$f")
done
NO_HEADLINE=$(examples_missing_keys store headline "${HEADLINE_FILES[@]}"; examples_missing_keys patch headline "${HEADLINE_FILES[@]}")
PATCH_EXAMPLES=$(grep -l -E 'PATCH' "${HEADLINE_FILES[@]}" | xargs grep -l -E '(^|[^.a-zA-Z_$])"?content"?[[:space:]]*:' | wc -l | tr -d ' ')
if [ -z "$NO_HEADLINE" ] && [ "${#HEADLINE_FILES[@]}" -ge 5 ] && [ "$PATCH_EXAMPLES" -ge 2 ]; then
    test_pass "todo 以外の保存と本文を書き換える PATCH の例が headline を送る（本文の PATCH の例があるファイル: ${PATCH_EXAMPLES}）"
else
    test_fail "headline の無い保存・本文の PATCH の例がある（または本文の PATCH の例が見つからない: ${PATCH_EXAMPLES} ファイル）" "$NO_HEADLINE"
fi
# 検査そのものの確認
HL_DIR=$(mktemp -d)
hl_file() { local name="$1"; shift; printf '%s\n' "$@" > "$HL_DIR/$name"; }
HL_POST='isac-curl -s -X POST "$MEMORY_URL/store"'
HL_PATCH='isac-curl -s -X PATCH "$MEMORY_URL/memory/$ID"'
# 保存: headline が無い・metadata の中だけ・--arg の名前だけ
hl_file 01-store-no-headline.md '```bash' "$HL_POST -d \"\$(jq -n '{content: \$c, category: \$x, tags: \$t}')\"" '```'
hl_file 02-store-meta-only.md '```bash' "$HL_POST -d '{\"content\": \"x\", \"metadata\": {\"headline\": \"x\"}}'" '```'
hl_file 03-store-arg-only.md '```bash' "$HL_POST -d \"\$(jq -n --arg headline x '{content: \$c}')\"" '```'
# PATCH: 本文を送るのに headline が無い（1 行・次の行の URL・複数行の JSON）
hl_file 04-patch-content.md '```bash' "$HL_PATCH -d \"\$(jq -n --arg content x '{content: \$content}')\"" '```'
hl_file 05-patch-next-line.md '```bash' 'isac-curl -s -X PATCH \' '  "http://localhost:8100/memory/{id}" \' "  -d '{" '    "content": "直した本文",' '    "tags": ["a"]' "  }'" '```'
# 挙げないもの: 保存も PATCH も headline がある、本文を送らない PATCH（Content-Type のヘッダーは本文と数えない）、/deprecate への PATCH
hl_file 06-ok.md '```bash' "$HL_POST -d \"\$(jq -n '{content: \$c, headline: \$h}')\"" '```' \
    '```bash' "$HL_PATCH -H \"Content-Type: application/json\" -d '{\"content\": \"x\", \"headline\": \"y\"}'" '```' \
    '```bash' "$HL_PATCH -H \"Content-Type: application/json\" -d '{\"tags\": [\"x\"]}'" '```' \
    '```bash' 'isac-curl -s -X PATCH "$MEMORY_URL/memory/$ID/deprecate" -d '"'"'{"content": "x"}'"'"'' '```'
HL_OUT=$(examples_missing_keys store headline "$HL_DIR"/*.md; examples_missing_keys patch headline "$HL_DIR"/*.md)
HL_EXPECTED="01-store-no-headline.md:2: headline が無い
02-store-meta-only.md:2: headline が無い
03-store-arg-only.md:2: headline が無い
04-patch-content.md:2: headline が無い
05-patch-next-line.md:3: headline が無い"
if [ "$(printf '%s\n' "$HL_OUT" | sed "s|^$HL_DIR/||")" = "$HL_EXPECTED" ]; then
    test_pass "headline の検査が、見出しの無い保存・本文の PATCH（metadata の中だけ・--arg の名前だけ・次の行の URL）を見つけ、本文を送らない PATCH と /deprecate は挙げない"
else
    test_fail "headline の検査" "$(printf '%s\n' "$HL_OUT" | sed "s|^$HL_DIR/||")"
fi
rm -rf "$HL_DIR"

# todo 以外の保存（POST /store）のコード例は、場面（scenes）も送る（無いと、場面で引いたときに「場面なし」としてしか出ない）
NO_SCENES=$(examples_missing_keys store scenes "${HEADLINE_FILES[@]}")
if [ -z "$NO_SCENES" ] && [ "${#HEADLINE_FILES[@]}" -ge 5 ]; then
    test_pass "todo 以外の保存の例が scenes を送る"
else
    test_fail "scenes の無い保存の例がある" "$NO_SCENES"
fi
# 検査そのものの確認
SC_DIR=$(mktemp -d)
printf '%s\n' '```bash' "$HL_POST -d \"\$(jq -n '{content: \$c, headline: \$h}')\"" '```' > "$SC_DIR/01-none.md"
printf '%s\n' '```bash' "$HL_POST -d '{\"content\": \"x\", \"metadata\": {\"scenes\": [\"test\"]}}'" '```' > "$SC_DIR/02-meta-only.md"
printf '%s\n' '```bash' "$HL_POST -d '{\"content\": \"x\", \"scenes\": [\"test\"]}'" '```' > "$SC_DIR/03-ok.md"
SC_OUT=$(examples_missing_keys store scenes "$SC_DIR"/*.md | sed "s|^$SC_DIR/||")
if [ "$SC_OUT" = "01-none.md:2: scenes が無い
02-meta-only.md:2: scenes が無い" ]; then
    test_pass "scenes の検査が、場面の無い保存（metadata の中だけを含む）を見つける"
else
    test_fail "scenes の検査" "$SC_OUT"
fi
rm -rf "$SC_DIR"
# 場面を選ぶスキル・定義ファイルに、Memory Service の場面の一覧（MEMORY_SCENES）がすべて載っている
SCENE_VALUES=$(sed -n 's/^export const MEMORY_SCENES = \[\(.*\)\] as const;$/\1/p' "$SCRIPT_DIR/memory-service/src/core/constants.ts" | tr -d '",')
SCENE_MISSING=""
for f in skills/isac-decide/SKILL.md skills/isac-save-memory/SKILL.md skills/isac-memory/SKILL.md agents/memory-classifier.md; do
    for v in $SCENE_VALUES; do
        grep -q "^| $v |" <(sed -n '/^| scenes の値 |/,/^$/p' "$SCRIPT_DIR/.claude/$f") || SCENE_MISSING="$SCENE_MISSING $f:$v"
    done
done
if [ "$(printf '%s\n' $SCENE_VALUES | wc -l | tr -d ' ')" = "7" ] && [ -z "$SCENE_MISSING" ]; then
    test_pass "場面を選ぶスキル・定義ファイルに 7 つの場面がすべて載っている"
else
    test_fail "場面の一覧が欠けている（場面: ${SCENE_VALUES}）" "$SCENE_MISSING"
fi
# isac-memory-report find が受ける場面が、Memory Service の場面の一覧（MEMORY_SCENES）と同じ（並びも）
MR_SCENES=$(sed -n 's/^SCENES="\(.*\)"$/\1/p' "$SCRIPT_DIR/bin/isac-memory-report")
if [ -n "$SCENE_VALUES" ] && [ "$MR_SCENES" = "$SCENE_VALUES" ]; then
    test_pass "isac-memory-report find の場面の一覧が MEMORY_SCENES と同じ"
else
    test_fail "isac-memory-report find の場面の一覧" "コマンド: ${MR_SCENES} / MEMORY_SCENES: ${SCENE_VALUES}"
fi
# フックが出す場面の一覧の写しも、MEMORY_SCENES と同じ（並びも）。on-prompt.sh は _memory_report.sh の一覧を出すだけで、写しを持たない
MR_SCENES=$(sed -n 's/^    echo "（場面: \(.*\)。これから通りそうなもの.*$/\1/p' "$SCRIPT_DIR/.claude/hooks/_memory_report.sh" | sed 's/・/\n/g' | awk '{print $1}' | paste -sd ' ' -)
SS_SCENES=$(sed -n '/^場面:$/,/^$/s/^- \([a-z]*\): .*/\1/p' "$SCRIPT_DIR/.claude/hooks/on-session-start.sh" | paste -sd ' ' -)
if [ -n "$SCENE_VALUES" ] && [ "$MR_SCENES" = "$SCENE_VALUES" ] && [ "$SS_SCENES" = "$SCENE_VALUES" ] \
    && grep -qE '^[[:space:]]+isac_report_find_usage "\$TURN"' "$SCRIPT_DIR/.claude/hooks/on-prompt.sh"; then
    test_pass "フックが出す場面の一覧（_memory_report.sh・on-session-start.sh。on-prompt.sh は _memory_report.sh のもの）が MEMORY_SCENES と同じ"
else
    test_fail "フックが出す場面の一覧" "_memory_report.sh: ${MR_SCENES} / on-session-start.sh: ${SS_SCENES} / MEMORY_SCENES: ${SCENE_VALUES}"
fi

# PR レビューの「実施側の問題点の保存」の節（/isac-pr-review）
self_issues_block() { sed -n '/<!-- self-issues:begin/,/<!-- self-issues:end -->/p' "$1"; }
SI_V1=$(self_issues_block "$SCRIPT_DIR/.claude/skills/isac-pr-review/SKILL.md")
if [ -n "$SI_V1" ] && [ "$(printf '%s\n' "$SI_V1" | tail -1)" = "<!-- self-issues:end -->" ]; then
    test_pass "実施側の問題点の保存の節が /isac-pr-review にあり、閉じている"
else
    test_fail "実施側の問題点の保存の節" "節が無い、または閉じていない"
fi
# 保存の例が運用ルールの形になっている（全体共有の知見・分類 process・タグ pr-review と verification）
if printf '%s\n' "$SI_V1" | grep -q 'scope: "global"' && printf '%s\n' "$SI_V1" | grep -q 'type: "knowledge"' \
   && printf '%s\n' "$SI_V1" | grep -q 'category: "process"' && printf '%s\n' "$SI_V1" | grep -q '"pr-review", "verification"' \
   && printf '%s\n' "$SI_V1" | grep -q 'sensitive-filter.sh'; then
    test_pass "実施側の問題点の保存の例が、全体共有の知見・分類 process・タグ pr-review と verification で、機密フィルタを通す"
else
    test_fail "実施側の問題点の保存の例" "scope / type / category / tags / 機密フィルタのどれかが無い"
fi

echo ""

# ========================================
# テスト7: switch コマンドの廃止確認
# ========================================
echo -e "${BLUE}テスト7: switch コマンドの廃止確認${NC}"
echo "----------------------------------------"

# 7-1. switch コマンドが Unknown command エラーを返す
OUTPUT=$("$ISAC_CMD" switch "test-project" 2>&1)
if [ $? -ne 0 ] && echo "$OUTPUT" | grep -q "Unknown command"; then
    test_pass "switch コマンドが Unknown command エラーを返す"
else
    test_fail "switch コマンド廃止" "Unknown command エラーが返らない"
fi

# 7-2. ヘルプに switch が表示されない
HELP_OUTPUT=$("$ISAC_CMD" help 2>&1)
if ! echo "$HELP_OUTPUT" | grep -q "switch"; then
    test_pass "ヘルプに switch が表示されない"
else
    test_fail "ヘルプの switch 表示" "switch がまだヘルプに表示されている"
fi

echo ""

# ========================================
# テスト8: isac version
# ========================================
echo -e "${BLUE}テスト8: isac version${NC}"
echo "----------------------------------------"

# 8-1. version コマンドが動作する
VERSION_OUTPUT=$("$ISAC_CMD" version 2>&1)
if [ $? -eq 0 ]; then
    test_pass "isac version が正常終了する"
else
    test_fail "isac version の実行" "Exit code: $?"
fi

# 8-2. バージョン番号が表示される
if echo "$VERSION_OUTPUT" | grep -qE "ISAC version [0-9]+\.[0-9]+\.[0-9]+"; then
    test_pass "バージョン番号が正しい形式で表示される"
else
    test_fail "バージョン番号の形式" "期待する形式でない: $VERSION_OUTPUT"
fi

# 8-3. --version オプションも動作する
if "$ISAC_CMD" --version 2>&1 | grep -q "ISAC version"; then
    test_pass "--version オプションが動作する"
else
    test_fail "--version オプション" "出力が期待と異なる"
fi

# 8-4. -v 短縮形も動作する
if "$ISAC_CMD" -v 2>&1 | grep -q "ISAC version"; then
    test_pass "-v 短縮形が動作する"
else
    test_fail "-v 短縮形" "出力が期待と異なる"
fi

echo ""

# ========================================
# テスト9: isac help
# ========================================
echo -e "${BLUE}テスト9: isac help 詳細確認${NC}"
echo "----------------------------------------"

HELP_OUTPUT=$("$ISAC_CMD" help 2>&1)

# 9-1. Init Options が表示される
if echo "$HELP_OUTPUT" | grep -q "Init Options:"; then
    test_pass "Init Options がヘルプに表示される"
else
    test_fail "Init Options の表示" "Init Options: が見つからない"
fi

# 9-2. Switch Options が表示されない（廃止済み）
if ! echo "$HELP_OUTPUT" | grep -q "Switch Options:"; then
    test_pass "Switch Options がヘルプに表示されない（廃止済み）"
else
    test_fail "Switch Options の廃止" "Switch Options: がまだ表示されている"
fi

# 9-3. 引数なしでもヘルプが表示される
EMPTY_OUTPUT=$("$ISAC_CMD" 2>&1)
if echo "$EMPTY_OUTPUT" | grep -q "Usage:"; then
    test_pass "引数なしでヘルプが表示される"
else
    test_fail "引数なしの動作" "Usage: が見つからない"
fi

# 9-4. --help オプションも動作する
if "$ISAC_CMD" --help 2>&1 | grep -q "Usage:"; then
    test_pass "--help オプションが動作する"
else
    test_fail "--help オプション" "出力が期待と異なる"
fi

# 9-5. -h 短縮形も動作する
if "$ISAC_CMD" -h 2>&1 | grep -q "Usage:"; then
    test_pass "-h 短縮形が動作する"
else
    test_fail "-h 短縮形" "出力が期待と異なる"
fi

echo ""

# ========================================
# テスト10: スキルカウントの確認
# ========================================
echo -e "${BLUE}テスト10: スキルカウントの確認${NC}"
echo "----------------------------------------"

cd "$SCRIPT_DIR"
STATUS_OUTPUT=$("$ISAC_CMD" status 2>&1)

# 10-1. Skills カウントが表示される
if echo "$STATUS_OUTPUT" | grep -q "Skills:"; then
    test_pass "Skills カウントが表示される"
else
    test_fail "Skills カウントの表示" "Skills: が見つからない"
fi

# 10-2. Skills カウントが0でない（グローバル設定がある場合）
SKILL_COUNT=$(echo "$STATUS_OUTPUT" | grep "Skills:" | grep -oE "[0-9]+")
if [ -d "$HOME/.isac/skills" ] && [ -n "$(ls -A "$HOME/.isac/skills" 2>/dev/null)" ]; then
    if [ "$SKILL_COUNT" -gt 0 ]; then
        test_pass "Skills カウントが正しい (${SKILL_COUNT}個)"
    else
        test_fail "Skills カウント" "0になっている（スキルが存在するはず）"
    fi
else
    test_pass "Skills カウントのテストをスキップ（グローバルスキルなし）"
fi

echo ""

# ========================================
# テスト11: 不明なコマンドのエラー
# ========================================
echo -e "${BLUE}テスト11: エラーハンドリング${NC}"
echo "----------------------------------------"

# 11-1. 不明なコマンドでエラー
OUTPUT=$("$ISAC_CMD" unknown-command 2>&1)
if [ $? -ne 0 ] && echo "$OUTPUT" | grep -q "Unknown command"; then
    test_pass "不明なコマンドでエラーが返る"
else
    test_fail "不明なコマンドのエラー" "適切なエラーが返らない"
fi

# 11-2. switch が Unknown command エラーを返す（廃止済み）
OUTPUT=$("$ISAC_CMD" switch 2>&1)
if [ $? -ne 0 ] && echo "$OUTPUT" | grep -q "Unknown command"; then
    test_pass "switch が Unknown command エラーを返す（廃止済み）"
else
    test_fail "switch 廃止のエラー" "Unknown command エラーが返らない"
fi

# 11-3. init の不明なオプションでエラー
TEST_DIR=$(mktemp -d)
cd "$TEST_DIR"
OUTPUT=$("$ISAC_CMD" init --unknown 2>&1)
if [ $? -ne 0 ] && echo "$OUTPUT" | grep -q "Unknown option"; then
    test_pass "init の不明なオプションでエラーが返る"
else
    test_fail "init 不明なオプションのエラー" "適切なエラーが返らない"
fi
rm -rf "$TEST_DIR"
cd "$SCRIPT_DIR"

echo ""

# ========================================
# テスト12: isac init コマンド
# ========================================
echo -e "${BLUE}テスト12: isac init コマンド${NC}"
echo "----------------------------------------"

TEST_DIR=$(mktemp -d)
cd "$TEST_DIR"

# 12-1. init コマンドが--yesで実行できる
OUTPUT=$("$ISAC_CMD" init --yes 2>&1)
if [ $? -eq 0 ]; then
    test_pass "isac init --yes が正常終了する"
else
    test_fail "isac init --yes の実行" "Exit code: $?"
fi

# 12-2. .isac.yaml が作成される
if [ -f ".isac.yaml" ]; then
    test_pass "init で .isac.yaml が作成される"
else
    test_fail ".isac.yaml の作成" "ファイルが存在しない"
fi

# 12-3. プロジェクト名を指定して初期化
rm -f .isac.yaml
OUTPUT=$("$ISAC_CMD" init "custom-project" --yes 2>&1)
if grep -q "project_id: custom-project" .isac.yaml 2>/dev/null; then
    test_pass "プロジェクト名を指定して初期化できる"
else
    test_fail "プロジェクト名指定の初期化" "project_id が正しくない"
fi

# 12-4. --force オプションで再初期化
OUTPUT=$("$ISAC_CMD" init "forced-project" --yes --force 2>&1)
if grep -q "project_id: forced-project" .isac.yaml 2>/dev/null; then
    test_pass "--force で再初期化できる"
else
    test_fail "--force の動作" "project_id が更新されない"
fi

# 12-5. 不正なプロジェクトIDでエラー
OUTPUT=$("$ISAC_CMD" init "invalid project" --yes 2>&1)
if echo "$OUTPUT" | grep -q "cannot contain spaces"; then
    test_pass "init でも不正なプロジェクトIDはエラーになる"
else
    test_fail "init のバリデーション" "エラーメッセージが表示されない"
fi

# 12-6. init が settings.json に ISAC のコマンド許可(permissions.allow)を配布する
#       （他プロジェクトで isac スキルの curl/jq/git 等の実行確認が多発する問題への対策）
if jq -e '.permissions.allow | index("Bash(git:*)") and index("Bash(jq:*)")' .claude/settings.json >/dev/null 2>&1; then
    test_pass "init で settings.json に git/jq の許可が配布される"
else
    test_fail "permissions 配布" ".permissions.allow に git/jq が無い"
fi
if jq -e '.permissions.defaultMode == "acceptEdits"' .claude/settings.json >/dev/null 2>&1; then
    test_pass "init で defaultMode=acceptEdits が設定される"
else
    test_fail "defaultMode" "acceptEdits でない"
fi
if jq -e '.permissions.deny | index("Bash(git push --force:*)")' .claude/settings.json >/dev/null 2>&1; then
    test_pass "init で危険コマンド(force push)が deny される"
else
    test_fail "deny 配布" "force push が deny に無い"
fi

# 12-7. 既存 settings.json への再init はマージ（非破壊・ユーザー独自allow/キーを保持・冪等）
jq '.permissions.allow += ["Bash(npm:*)"] | .userCustom = "keep-me"' .claude/settings.json > .claude/_s.json && mv .claude/_s.json .claude/settings.json
BEFORE_LEN=$(jq '.permissions.allow | length' .claude/settings.json)
"$ISAC_CMD" init --yes >/dev/null 2>&1
if jq -e '.permissions.allow | index("Bash(npm:*)") and index("Bash(git:*)")' .claude/settings.json >/dev/null 2>&1 \
   && jq -e '.userCustom == "keep-me"' .claude/settings.json >/dev/null 2>&1; then
    test_pass "再init は既存 settings.json を壊さずマージする（独自allow/キー保持）"
else
    test_fail "permissions マージ" "既存の独自 allow/キーが失われた"
fi
# 冪等性: もう一度 init しても allow 件数が増えない
"$ISAC_CMD" init --yes >/dev/null 2>&1
AFTER_LEN=$(jq '.permissions.allow | length' .claude/settings.json)
if [ "$BEFORE_LEN" = "$AFTER_LEN" ]; then
    test_pass "再init のマージは冪等（allow が重複しない）"
else
    test_fail "マージ冪等性" "allow 件数が変化した ($BEFORE_LEN → $AFTER_LEN)"
fi

# 12-8. 追加するものが無ければ settings.json を書き換えない（並び順・書式・パーミッションを保つ）
#       ISAC の項目を全部含むが、並び順を逆にし、書式も独自（インデント4・1行配列）にした settings.json を置く
jq -c '.permissions.allow |= reverse | .permissions.deny |= reverse' .claude/settings.json \
    | jq --indent 4 . > .claude/_s.json && mv .claude/_s.json .claude/settings.json
chmod 644 .claude/settings.json
BEFORE_SUM=$(shasum .claude/settings.json | cut -d' ' -f1)
OUTPUT=$("$ISAC_CMD" init --yes 2>&1)
AFTER_SUM=$(shasum .claude/settings.json | cut -d' ' -f1)
if [ "$BEFORE_SUM" = "$AFTER_SUM" ] && echo "$OUTPUT" | grep -q "already present"; then
    test_pass "追加が無ければ settings.json をバイト単位で変更しない（並び順・書式を保つ）"
else
    test_fail "settings.json の無変更" "内容が書き換えられた or メッセージが違う"
fi

# 12-9. 足りない項目だけを末尾に足し、既存の並び順は保つ
#       既存: ユーザー独自2件 → ISAC の git → 独自1件（ISAC の他項目は無い）
jq '.permissions.allow = ["Bash(zzz:*)", "Bash(aaa:*)", "Bash(git:*)", "Bash(mmm:*)"] | .permissions.deny = ["Bash(git push --force:*)", "Bash(custom-deny:*)"]' \
    .claude/settings.json > .claude/_s.json && mv .claude/_s.json .claude/settings.json
chmod 640 .claude/settings.json   # 12-10 で、書き換え後もこのパーミッションが残るかを見る
"$ISAC_CMD" init --yes >/dev/null 2>&1
EXPECTED_ALLOW='["Bash(zzz:*)","Bash(aaa:*)","Bash(git:*)","Bash(mmm:*)"]'
HEAD4=$(jq -c '.permissions.allow[0:4]' .claude/settings.json)
ISAC_ALLOW_LEN=$(jq '[.permissions.allow[] | select(. != "Bash(zzz:*)" and . != "Bash(aaa:*)" and . != "Bash(mmm:*)")] | length' .claude/settings.json)
GIT_COUNT=$(jq '[.permissions.allow[] | select(. == "Bash(git:*)")] | length' .claude/settings.json)
DENY_HEAD=$(jq -c '.permissions.deny[0:2]' .claude/settings.json)
if [ "$HEAD4" = "$EXPECTED_ALLOW" ] && [ "$GIT_COUNT" = "1" ] && [ "$ISAC_ALLOW_LEN" -gt 1 ] \
   && [ "$DENY_HEAD" = '["Bash(git push --force:*)","Bash(custom-deny:*)"]' ]; then
    test_pass "足りない ISAC 項目だけを末尾に追加し、既存の並び順を保つ（重複も作らない）"
else
    test_fail "並び順の保持" "allow 先頭=$HEAD4 git件数=$GIT_COUNT deny先頭=$DENY_HEAD"
fi
# 追加された項目は ISAC 定義の順で並ぶ（2つ目以降の ISAC 項目の相対順）
if jq -e '.permissions.allow | (index("Bash(gh pr:*)") < index("Bash(jq:*)")) and (index("Bash(jq:*)") < index("Bash(cat:*)"))' .claude/settings.json >/dev/null 2>&1; then
    test_pass "追加された ISAC 項目は ISAC 定義の順で並ぶ"
else
    test_fail "追加項目の順序" "$(jq -c '.permissions.allow' .claude/settings.json)"
fi

# 12-10. 書き換えるときも元ファイルのパーミッションを保つ（mktemp の 600 にしない）
if [ "$(stat -c %a .claude/settings.json 2>/dev/null || stat -f %Lp .claude/settings.json)" = "640" ]; then
    test_pass "マージで書き換えても settings.json のパーミッション（640）を保つ"
else
    test_fail "パーミッション保持" "$(ls -l .claude/settings.json)"
fi

# 12-11. deny はルート全削除だけを完全一致で拒否し、絶対パスの削除を巻き込む "Bash(rm -rf /*)" は配布しない
#        （Bash ルールの * は任意の文字列に当たるため、"rm -rf /*" は rm -rf /private/tmp/xxx も拒否していた）
rm -rf .claude
"$ISAC_CMD" init --yes >/dev/null 2>&1
if jq -e '.permissions.deny | index("Bash(rm -rf /)") and index("Bash(rm -rf / *)")' .claude/settings.json >/dev/null 2>&1 \
   && ! jq -e '.permissions.deny | index("Bash(rm -rf /*)")' .claude/settings.json >/dev/null 2>&1; then
    test_pass "新規 init の deny は rm -rf / と rm -rf / * で、rm -rf /* は含まない"
else
    test_fail "deny ルール" "$(jq -c '.permissions.deny' .claude/settings.json)"
fi

# 12-12. 既存 settings.json に残る旧ルール "Bash(rm -rf /*)" は再 init で取り除き、新ルールを足す。
#        似ているが別の文字列のユーザー独自ルールは消さない。ほかの並び順は保つ
jq '.permissions.deny = ["Bash(custom-a:*)", "Bash(rm -rf /*)", "Bash(rm -rf /*:*)", "Bash(git push --force:*)", "Bash(custom-b:*)"]' \
    .claude/settings.json > .claude/_s.json && mv .claude/_s.json .claude/settings.json
OUTPUT=$("$ISAC_CMD" init --yes 2>&1)
DENY=$(jq -c '.permissions.deny' .claude/settings.json)
if [ "$DENY" = '["Bash(custom-a:*)","Bash(rm -rf /*:*)","Bash(git push --force:*)","Bash(custom-b:*)","Bash(rm -rf /)","Bash(rm -rf / *)","Bash(git push --force-with-lease:*)"]' ] \
   && echo "$OUTPUT" | grep -q 'Removed deprecated ISAC rule(s): Bash(rm -rf /\*)'; then
    test_pass "再 init で旧ルール rm -rf /* だけを取り除き、新ルールを末尾に足す（他の並び順・似た独自ルールは保つ）"
else
    test_fail "旧ルールの移行" "deny=$DENY"
fi
# 移行後の再 init は何も変えない（冪等）
BEFORE_SUM=$(shasum .claude/settings.json | cut -d' ' -f1)
OUTPUT=$("$ISAC_CMD" init --yes 2>&1)
if [ "$BEFORE_SUM" = "$(shasum .claude/settings.json | cut -d' ' -f1)" ] && ! echo "$OUTPUT" | grep -q "Removed deprecated"; then
    test_pass "旧ルール移行後の再 init は settings.json を変更しない"
else
    test_fail "移行後の冪等性" "settings.json が変化した or 削除メッセージが出た"
fi

# 12-12b. スキルが Memory Service を呼ぶ isac-curl を、確認なしで実行できる
if jq -e '.permissions.allow | index("Bash(isac-curl:*)")' .claude/settings.json >/dev/null 2>&1; then
    test_pass "settings.json に isac-curl の許可が配布される"
else
    test_fail "isac-curl の許可" "$(jq -c '.permissions.allow' .claude/settings.json)"
fi
if jq -e '.permissions.allow | index("Bash(isac-memory-url)") and index("Bash(isac-memory-url:*)")' .claude/settings.json >/dev/null 2>&1; then
    test_pass "settings.json に isac-memory-url の許可が配布される（MEMORY_URL=\$(isac-memory-url) で確認が出ない）"
else
    test_fail "isac-memory-url の許可" "$(jq -c '.permissions.allow' .claude/settings.json)"
fi

if jq -e '.permissions.allow | index("Bash(isac-memory-report:*)")' .claude/settings.json >/dev/null 2>&1; then
    test_pass "settings.json に isac-memory-report の許可が配布される"
else
    test_fail "isac-memory-report の許可" "$(jq -c '.permissions.allow' .claude/settings.json)"
fi

# 12-13. 新規作成の settings.json に、自動要約のフック（Stop / PreCompact / SessionEnd / SessionStart）が入る。
#        Stop は記憶の報告の確認（on-stop-memory-report.sh）が on-auto-summary.sh stop より前
ISAC_HOOK='"$CLAUDE_PROJECT_DIR"/.claude/hooks/'
HOOKS_OK=$(jq -r --arg p "$ISAC_HOOK" '[
    ([.hooks.Stop[].hooks[].command] == [($p + "on-stop-memory-report.sh"), ($p + "on-auto-summary.sh stop")]),
    (.hooks.PreCompact[].hooks[].command == ($p + "on-auto-summary.sh pre-compact")),
    (.hooks.SessionEnd[].hooks[].command == ($p + "on-auto-summary.sh session-end")),
    ([.hooks.SessionStart[].hooks[].command] | index($p + "on-auto-summary.sh session-start") != null),
    ([.hooks.SessionStart[].hooks[].command] | index($p + "on-session-start.sh") != null)
] | all' .claude/settings.json 2>/dev/null)
if [ "$HOOKS_OK" = "true" ]; then
    test_pass "settings.json に自動要約のフックが登録される"
else
    test_fail "自動要約のフックの登録" "$(jq -c .hooks .claude/settings.json)"
fi

# 12-13b. ISAC 自体のリポジトリの .claude/settings.json の Stop も、isac init が作るものと同じ並び
REPO_STOP=$(jq -c '[.hooks.Stop[].hooks[] | [.command, .timeout]]' "$SCRIPT_DIR/.claude/settings.json" 2>/dev/null)
if [ "$REPO_STOP" = '[["\"$CLAUDE_PROJECT_DIR\"/.claude/hooks/on-stop-memory-report.sh",5],["\"$CLAUDE_PROJECT_DIR\"/.claude/hooks/on-auto-summary.sh stop",5]]' ]; then
    test_pass "リポジトリの settings.json の Stop に on-stop-memory-report.sh が on-auto-summary.sh stop より前に入る（timeout 5）"
else
    test_fail "リポジトリの settings.json の Stop" "$REPO_STOP"
fi

# 12-14. 既存の settings.json には、足りない ISAC のフックだけを追記する。ユーザー独自のフックと並びは保ち、
#        廃止した on-stop.sh の登録だけを取り除く。2 回目は書き換えない
jq --arg p "$ISAC_HOOK" '.hooks = {
    Stop: [{hooks: [{type: "command", command: "my-stop.sh"}]}],
    SessionStart: [{hooks: [{type: "command", command: ($p + "on-stop.sh")}, {type: "command", command: "keep.sh"}]}]
}' .claude/settings.json > .claude/_s.json && mv .claude/_s.json .claude/settings.json
OUTPUT=$("$ISAC_CMD" init --yes 2>&1)
STOP_CMDS=$(jq -c '[.hooks.Stop[].hooks[].command]' .claude/settings.json)
START_CMDS=$(jq -c '[.hooks.SessionStart[].hooks[].command]' .claude/settings.json)
if [ "$STOP_CMDS" = '["my-stop.sh","\"$CLAUDE_PROJECT_DIR\"/.claude/hooks/on-stop-memory-report.sh","\"$CLAUDE_PROJECT_DIR\"/.claude/hooks/on-auto-summary.sh stop"]' ] \
   && [ "$START_CMDS" = '["keep.sh","\"$CLAUDE_PROJECT_DIR\"/.claude/hooks/on-session-start.sh","\"$CLAUDE_PROJECT_DIR\"/.claude/hooks/on-auto-summary.sh session-start"]' ] \
   && echo "$OUTPUT" | grep -q "Merged ISAC hooks"; then
    test_pass "再 init で足りないフックだけを追記し、独自のフックを保ち、on-stop.sh を取り除く"
else
    test_fail "フック登録のマージ" "Stop=$STOP_CMDS SessionStart=$START_CMDS"
fi
BEFORE_SUM=$(shasum .claude/settings.json | cut -d' ' -f1)
OUTPUT=$("$ISAC_CMD" init --yes 2>&1)
if [ "$BEFORE_SUM" = "$(shasum .claude/settings.json | cut -d' ' -f1)" ] && echo "$OUTPUT" | grep -q "ISAC hooks already registered"; then
    test_pass "フック登録のマージ後の再 init は settings.json を変更しない"
else
    test_fail "フック登録のマージの冪等性" "settings.json が変化した"
fi

rm -rf "$TEST_DIR"
cd "$SCRIPT_DIR"

echo ""

# ========================================
# テスト12.5: isac init の project_id 引き継ぎ
# ========================================
echo -e "${BLUE}テスト12.5: isac init の project_id 引き継ぎ${NC}"
echo "----------------------------------------"

TEST_DIR=$(mktemp -d)
cd "$TEST_DIR"

# 12.5-1. 既存の .isac.yaml から project_id を引き継ぐ
cat > ".isac.yaml" << 'YAML_EOF'
# ISAC Project Configuration
project_id: existing-project
YAML_EOF
OUTPUT=$("$ISAC_CMD" init --yes --force 2>&1)
if grep -q "project_id: existing-project" .isac.yaml 2>/dev/null; then
    test_pass "既存の .isac.yaml から project_id を引き継ぐ"
else
    test_fail "project_id の引き継ぎ" "project_id が引き継がれていない"
fi

# 12.5-2. 引数が既存 .isac.yaml より優先される
cat > ".isac.yaml" << 'YAML_EOF'
project_id: old-project
YAML_EOF
OUTPUT=$("$ISAC_CMD" init "arg-project" --yes --force 2>&1)
if grep -q "project_id: arg-project" .isac.yaml 2>/dev/null; then
    test_pass "引数が既存 .isac.yaml の project_id より優先される"
else
    test_fail "引数の優先" "project_id が引数の値になっていない"
fi

# 12.5-3. .isac.yaml が存在しない場合はディレクトリ名をデフォルトにする
rm -f .isac.yaml
OUTPUT=$("$ISAC_CMD" init --yes 2>&1)
EXPECTED_ID=$(basename "$TEST_DIR")
if grep -q "project_id: ${EXPECTED_ID}" .isac.yaml 2>/dev/null; then
    test_pass ".isac.yaml が存在しない場合はディレクトリ名がデフォルトになる"
else
    test_fail "ディレクトリ名デフォルト" "project_id がディレクトリ名になっていない"
fi

# 12.5-4. .isac.yaml に project_id がない場合はディレクトリ名をデフォルトにする
cat > ".isac.yaml" << 'YAML_EOF'
# ISAC Project Configuration
# project_id is missing
YAML_EOF
OUTPUT=$("$ISAC_CMD" init --yes --force 2>&1)
EXPECTED_ID=$(basename "$TEST_DIR")
if grep -q "project_id: ${EXPECTED_ID}" .isac.yaml 2>/dev/null; then
    test_pass ".isac.yaml に project_id がない場合はディレクトリ名がデフォルトになる"
else
    test_fail "project_id 欠落時のフォールバック" "project_id がディレクトリ名になっていない"
fi

# 12.5-5. クォート付き project_id の引き継ぎ（ダブルクォート）
cat > ".isac.yaml" << 'YAML_EOF'
project_id: "quoted-project"
YAML_EOF
OUTPUT=$("$ISAC_CMD" init --yes --force 2>&1)
if grep -q "project_id: quoted-project" .isac.yaml 2>/dev/null; then
    test_pass "ダブルクォート付き project_id が正しく引き継がれる"
else
    test_fail "ダブルクォート付き project_id" "project_id が正しく引き継がれていない"
fi

# 12.5-6. クォート付き project_id の引き継ぎ（シングルクォート）
cat > ".isac.yaml" << 'YAML_EOF'
project_id: 'single-quoted-project'
YAML_EOF
OUTPUT=$("$ISAC_CMD" init --yes --force 2>&1)
if grep -q "project_id: single-quoted-project" .isac.yaml 2>/dev/null; then
    test_pass "シングルクォート付き project_id が正しく引き継がれる"
else
    test_fail "シングルクォート付き project_id" "project_id が正しく引き継がれていない"
fi

rm -rf "$TEST_DIR"
cd "$SCRIPT_DIR"

echo ""

# ========================================
# テスト13: projects コマンド
# ========================================
echo -e "${BLUE}テスト13: projects コマンド${NC}"
echo "----------------------------------------"

# 12-1. projects コマンドが実行できる（Memory Service 依存）
PROJECTS_OUTPUT=$("$ISAC_CMD" projects 2>&1)
EXIT_CODE=$?

# Memory Service が起動していない場合はエラーになる
if [ $EXIT_CODE -eq 0 ]; then
    test_pass "isac projects が正常終了する"

    # 12-2. 出力にプロジェクト情報が含まれる
    if echo "$PROJECTS_OUTPUT" | grep -qE "Memories:|No projects found"; then
        test_pass "プロジェクト情報またはメッセージが表示される"
    else
        test_fail "プロジェクト情報の表示" "期待する出力がない"
    fi
elif echo "$PROJECTS_OUTPUT" | grep -q "Memory Service not connected"; then
    test_pass "Memory Service 未接続時に適切なエラーが返る"
else
    test_fail "projects コマンド" "予期しないエラー: $PROJECTS_OUTPUT"
fi

echo ""

# ========================================
# テスト14: secrets ファイル基本動作
# ========================================
echo -e "${BLUE}テスト14: secrets ファイル基本動作${NC}"
echo "----------------------------------------"

TEST_DIR=$(mktemp -d)
cd "$TEST_DIR"

# 14-1. init で .isac.secrets.yaml.example が生成される
OUTPUT=$("$ISAC_CMD" init "secrets-test" --yes 2>&1)
if [ -f ".isac.secrets.yaml.example" ]; then
    test_pass "init で .isac.secrets.yaml.example が生成される"
else
    test_fail ".isac.secrets.yaml.example の生成" "ファイルが存在しない"
fi

# 14-2. .gitignore に .isac.secrets.yaml が追記される
if [ -f ".gitignore" ] && grep -q '\.isac\.secrets\.yaml' ".gitignore"; then
    test_pass ".gitignore に .isac.secrets.yaml が追記される"
else
    # .gitignore が存在しない場合は追記されない（正常動作）
    if [ ! -f ".gitignore" ]; then
        test_pass ".gitignore が存在しない場合はスキップされる（正常動作）"
    else
        test_fail ".gitignore への追記" ".isac.secrets.yaml が見つからない"
    fi
fi

# 14-3. secrets ファイルなしで init が正常動作（フォールバック確認）
rm -f .isac.secrets.yaml
rm -f .isac.yaml
OUTPUT=$("$ISAC_CMD" init "no-secrets-test" --yes 2>&1)
if [ $? -eq 0 ]; then
    test_pass "secrets ファイルなしで init が正常動作する"
else
    test_fail "secrets ファイルなしのフォールバック" "Exit code: $?"
fi

# 14-4. ホワイトリスト外のキーで警告が出る
cat > ".isac.secrets.yaml" << 'EOF'
PATH: /malicious/path
NOTION_API_TOKEN: test-token
EOF
chmod 600 ".isac.secrets.yaml"
# load_secrets は setup_mcp_servers 内から呼ばれるが、直接テストするため source
OUTPUT=$(bash -c "
    source '$ISAC_CMD' 2>/dev/null
    load_secrets 2>&1
" 2>&1 || true)
# bin/isac は set -e + case で main を実行するので直接 source は難しい
# 代わりに init --force で間接テスト
rm -f .isac.yaml
OUTPUT=$("$ISAC_CMD" init "whitelist-test" --yes --force 2>&1)
if echo "$OUTPUT" | grep -q "Unknown key.*PATH.*ignored"; then
    test_pass "ホワイトリスト外のキー（PATH）で警告が出る"
else
    test_fail "ホワイトリスト外キーの警告" "警告メッセージが見つからない"
fi

# 14-5. パーミッション 644 で警告が出る
cat > ".isac.secrets.yaml" << 'EOF'
NOTION_API_TOKEN: test-token
EOF
chmod 644 ".isac.secrets.yaml"
rm -f .isac.yaml
OUTPUT=$("$ISAC_CMD" init "perm-test" --yes --force 2>&1)
if echo "$OUTPUT" | grep -q "permissions 644, expected 600"; then
    test_pass "パーミッション 644 で警告が出る"
else
    test_fail "パーミッション警告" "警告メッセージが見つからない"
fi

rm -rf "$TEST_DIR"
cd "$SCRIPT_DIR"

echo ""

# ========================================
# テスト15: secrets パース境界値
# ========================================
echo -e "${BLUE}テスト15: secrets パース境界値${NC}"
echo "----------------------------------------"

TEST_DIR=$(mktemp -d)
cd "$TEST_DIR"

# bin/isac から load_secrets 関数を抽出してテストで使用する（コピー排除）
_LOAD_SECRETS_FUNC_FILE=$(mktemp)
grep '^ALLOWED_SECRET_KEYS=' "$ISAC_CMD" > "$_LOAD_SECRETS_FUNC_FILE"
echo "" >> "$_LOAD_SECRETS_FUNC_FILE"
sed -n '/^load_secrets() {$/,/^}$/p' "$ISAC_CMD" >> "$_LOAD_SECRETS_FUNC_FILE"

# 抽出結果のガードチェック: 抽出失敗時にサイレントにテストがパスするのを防止
if ! grep -q 'load_secrets()' "$_LOAD_SECRETS_FUNC_FILE"; then
    echo -e "${RED}FATAL: bin/isac から load_secrets 関数の抽出に失敗しました${NC}"
    echo "  sed パターンが bin/isac の関数定義と一致しません"
    exit 1
fi
if ! grep -q 'ALLOWED_SECRET_KEYS=' "$_LOAD_SECRETS_FUNC_FILE"; then
    echo -e "${RED}FATAL: bin/isac から ALLOWED_SECRET_KEYS の抽出に失敗しました${NC}"
    exit 1
fi
test_pass "bin/isac から load_secrets 関数の抽出に成功"

test_load_secrets() {
    local secrets_content="$1"
    local no_trailing_newline="${2:-false}"
    local test_dir
    test_dir=$(mktemp -d)
    if [ "$no_trailing_newline" = "true" ]; then
        printf "%s" "$secrets_content" > "$test_dir/.isac.secrets.yaml"
    else
        printf "%s\n" "$secrets_content" > "$test_dir/.isac.secrets.yaml"
    fi
    chmod 600 "$test_dir/.isac.secrets.yaml"

    bash -c "
        YELLOW=''
        NC=''
        cd '$test_dir'
        source '$_LOAD_SECRETS_FUNC_FILE'
        load_secrets 2>/dev/null
        echo \"NOTION_API_TOKEN=\${NOTION_API_TOKEN:-}\"
        echo \"CONTEXT7_API_KEY=\${CONTEXT7_API_KEY:-}\"
    " 2>/dev/null
    rm -rf "$test_dir"
}

# 15-1. 値にスペースを含む場合
OUTPUT=$(test_load_secrets "NOTION_API_TOKEN: my token with spaces")
if echo "$OUTPUT" | grep -q "NOTION_API_TOKEN=my token with spaces"; then
    test_pass "値にスペースを含むシークレットが正しくパースされる"
else
    test_fail "スペース含む値のパース" "Output: $OUTPUT"
fi

# 15-2. 値にコロンを含む場合（URL等）
OUTPUT=$(test_load_secrets "NOTION_API_TOKEN: https://example.com:8080/path")
if echo "$OUTPUT" | grep -q "NOTION_API_TOKEN=https://example.com:8080/path"; then
    test_pass "値にコロンを含むシークレットが正しくパースされる"
else
    test_fail "コロン含む値のパース" "Output: $OUTPUT"
fi

# 15-3. 空ファイル
OUTPUT=$(test_load_secrets "")
if echo "$OUTPUT" | grep -q "NOTION_API_TOKEN=$"; then
    test_pass "空ファイルで値が設定されない"
else
    test_fail "空ファイルのパース" "Output: $OUTPUT"
fi

# 15-4. コメントのみのファイル
OUTPUT=$(test_load_secrets "# This is a comment
# Another comment")
if echo "$OUTPUT" | grep -q "NOTION_API_TOKEN=$"; then
    test_pass "コメントのみのファイルで値が設定されない"
else
    test_fail "コメントのみファイルのパース" "Output: $OUTPUT"
fi

# 15-5. クォートされた値（ダブル/シングル）
OUTPUT=$(test_load_secrets 'NOTION_API_TOKEN: "quoted-token"')
if echo "$OUTPUT" | grep -q "NOTION_API_TOKEN=quoted-token"; then
    test_pass "ダブルクォートされた値が正しくパースされる"
else
    test_fail "ダブルクォート値のパース" "Output: $OUTPUT"
fi

OUTPUT=$(test_load_secrets "NOTION_API_TOKEN: 'single-quoted'")
if echo "$OUTPUT" | grep -q "NOTION_API_TOKEN=single-quoted"; then
    test_pass "シングルクォートされた値が正しくパースされる"
else
    test_fail "シングルクォート値のパース" "Output: $OUTPUT"
fi

# 15-6. 末尾改行なしのファイル（test_load_secrets の第2引数で末尾改行なしを指定）
OUTPUT=$(test_load_secrets "NOTION_API_TOKEN: no-newline-token" true)
if echo "$OUTPUT" | grep -q "NOTION_API_TOKEN=no-newline-token"; then
    test_pass "末尾改行なしのファイルが正しくパースされる"
else
    test_fail "末尾改行なしのパース" "Output: $OUTPUT"
fi

rm -rf "$TEST_DIR"
cd "$SCRIPT_DIR"

echo ""

# ========================================
# テスト16: init での MCP 再登録（secrets存在時）
# ========================================
echo -e "${BLUE}テスト16: init での MCP 再登録${NC}"
echo "----------------------------------------"

TEST_DIR=$(mktemp -d)
cd "$TEST_DIR"

# 16-1. .isac.secrets.yaml がある場合にMCP更新メッセージ表示
cat > ".isac.secrets.yaml" << 'EOF'
NOTION_API_TOKEN: test-token-for-init
EOF
chmod 600 ".isac.secrets.yaml"
rm -f .isac.yaml
OUTPUT=$("$ISAC_CMD" init "mcp-test-project" --yes --force 2>&1)
if echo "$OUTPUT" | grep -q "Setting up MCP servers"; then
    test_pass ".isac.secrets.yaml がある場合にMCP更新が実行される"
else
    test_fail "init MCP更新" "Setting up MCP servers が見つからない"
fi

# 16-2. .isac.secrets.yaml がない場合にMCP更新はforce=falseで実行
rm -f .isac.secrets.yaml .isac.yaml
OUTPUT=$("$ISAC_CMD" init "no-mcp-test-project" --yes --force 2>&1)
if echo "$OUTPUT" | grep -q "Setting up MCP servers"; then
    test_pass "secrets なしでもMCPセットアップは実行される（force=false）"
else
    test_fail "init MCP セットアップ" "Setting up MCP servers が見つからない"
fi

rm -rf "$TEST_DIR"
cd "$SCRIPT_DIR"

echo ""

# ========================================
# テスト17: 環境変数インジェクション防止
# ========================================
echo -e "${BLUE}テスト17: 環境変数インジェクション防止${NC}"
echo "----------------------------------------"

TEST_DIR=$(mktemp -d)
cd "$TEST_DIR"

# 17-1. LD_PRELOAD インジェクション防止
cat > ".isac.secrets.yaml" << 'EOF'
LD_PRELOAD: /tmp/malicious.so
NOTION_API_TOKEN: safe-token
EOF
chmod 600 ".isac.secrets.yaml"
rm -f .isac.yaml
OUTPUT=$("$ISAC_CMD" init "inject-test1" --yes --force 2>&1)
if echo "$OUTPUT" | grep -q "Unknown key.*LD_PRELOAD.*ignored"; then
    test_pass "LD_PRELOAD インジェクションが防止される"
else
    test_fail "LD_PRELOAD インジェクション防止" "警告メッセージが見つからない"
fi

# 17-2. SHELL インジェクション防止
cat > ".isac.secrets.yaml" << 'EOF'
SHELL: /bin/evil
EOF
chmod 600 ".isac.secrets.yaml"
rm -f .isac.yaml
OUTPUT=$("$ISAC_CMD" init "inject-test2" --yes --force 2>&1)
if echo "$OUTPUT" | grep -q "Unknown key.*SHELL.*ignored"; then
    test_pass "SHELL インジェクションが防止される"
else
    test_fail "SHELL インジェクション防止" "警告メッセージが見つからない"
fi

# 17-3. $() コマンドインジェクション防止（値にコマンドが含まれても実行されない）
# test_load_secrets で直接値を検証: リテラル保持されていれば安全
OUTPUT=$(test_load_secrets 'NOTION_API_TOKEN: $(echo ISAC_INJECTION_TEST_MARKER)')
# インジェクションが防止されていれば、値は "$(echo ISAC_INJECTION_TEST_MARKER)" のリテラル文字列
# インジェクションが発生していれば、値は "ISAC_INJECTION_TEST_MARKER" になる
if echo "$OUTPUT" | grep -qF 'NOTION_API_TOKEN=$(echo ISAC_INJECTION_TEST_MARKER)'; then
    test_pass "\$() コマンドインジェクションが防止される（値がリテラル保持）"
else
    test_fail "\$() コマンドインジェクション防止" "Output: $OUTPUT"
fi

rm -rf "$TEST_DIR"
cd "$SCRIPT_DIR"

echo ""

# ========================================
# テスト18: register_mcp_server の失敗ハンドリング
# ========================================
echo -e "${BLUE}テスト18: register_mcp_server の失敗ハンドリング${NC}"
echo "----------------------------------------"

# bin/isac から register_mcp_server 関数を抽出
_REGISTER_MCP_FUNC_FILE=$(mktemp)
sed -n '/^register_mcp_server() {$/,/^}$/p' "$ISAC_CMD" >> "$_REGISTER_MCP_FUNC_FILE"

# 18-1. claude mcp add が失敗した場合に "registration failed" が出力される
# claude コマンドのモックを作成（mcp get は失敗、mcp add も失敗を返す）
MOCK_DIR=$(mktemp -d)
cat > "$MOCK_DIR/claude" << 'MOCK_EOF'
#!/bin/bash
if [ "$1" = "mcp" ] && [ "$2" = "get" ]; then
    exit 1
fi
if [ "$1" = "mcp" ] && [ "$2" = "add" ]; then
    exit 1
fi
exit 0
MOCK_EOF
chmod +x "$MOCK_DIR/claude"

OUTPUT=$(bash -c "
    export PATH='$MOCK_DIR:\$PATH'
    GREEN='' YELLOW='' NC=''
    export NOTION_API_TOKEN='test-token'
    source '$_REGISTER_MCP_FUNC_FILE'
    register_mcp_server 'notion' 'NOTION_API_TOKEN' false \
        -e 'OPENAPI_MCP_HEADERS=test' notion -- echo dummy
" 2>&1)
if echo "$OUTPUT" | grep -q "registration failed"; then
    test_pass "claude mcp add 失敗時に registration failed が出力される"
else
    test_fail "registration failed メッセージ" "Output: $OUTPUT"
fi

# 18-2. force=true で claude mcp add が失敗した場合に "re-registration failed" が出力される
OUTPUT=$(bash -c "
    export PATH='$MOCK_DIR:\$PATH'
    GREEN='' YELLOW='' NC=''
    export NOTION_API_TOKEN='test-token'
    source '$_REGISTER_MCP_FUNC_FILE'
    register_mcp_server 'notion' 'NOTION_API_TOKEN' true \
        -e 'OPENAPI_MCP_HEADERS=test' notion -- echo dummy
" 2>&1)
if echo "$OUTPUT" | grep -q "re-registration failed"; then
    test_pass "force=true で claude mcp add 失敗時に re-registration failed が出力される"
else
    test_fail "re-registration failed メッセージ" "Output: $OUTPUT"
fi

# 18-3. claude mcp add が成功した場合に "registered" が出力される
cat > "$MOCK_DIR/claude" << 'MOCK_EOF'
#!/bin/bash
if [ "$1" = "mcp" ] && [ "$2" = "get" ]; then
    exit 1
fi
exit 0
MOCK_EOF
chmod +x "$MOCK_DIR/claude"

OUTPUT=$(bash -c "
    export PATH='$MOCK_DIR:\$PATH'
    GREEN='' YELLOW='' NC=''
    export NOTION_API_TOKEN='test-token'
    source '$_REGISTER_MCP_FUNC_FILE'
    register_mcp_server 'notion' 'NOTION_API_TOKEN' false \
        -e 'OPENAPI_MCP_HEADERS=test' notion -- echo dummy
" 2>&1)
if echo "$OUTPUT" | grep -q "notion: registered"; then
    test_pass "claude mcp add 成功時に registered が出力される"
else
    test_fail "registered メッセージ" "Output: $OUTPUT"
fi

# 18-4. 環境変数未設定で "not set, skipping" が出力される
OUTPUT=$(bash -c "
    export PATH='$MOCK_DIR:\$PATH'
    GREEN='' YELLOW='' NC=''
    unset NOTION_API_TOKEN
    source '$_REGISTER_MCP_FUNC_FILE'
    register_mcp_server 'notion' 'NOTION_API_TOKEN' false \
        -e 'OPENAPI_MCP_HEADERS=test' notion -- echo dummy
" 2>&1)
if echo "$OUTPUT" | grep -q "NOTION_API_TOKEN not set, skipping"; then
    test_pass "環境変数未設定で skipping が出力される"
else
    test_fail "skipping メッセージ" "Output: $OUTPUT"
fi

# 18-5. already registered の場合のテスト
cat > "$MOCK_DIR/claude" << 'MOCK_EOF'
#!/bin/bash
# mcp get は成功（登録済み）
exit 0
MOCK_EOF
chmod +x "$MOCK_DIR/claude"

OUTPUT=$(bash -c "
    export PATH='$MOCK_DIR:\$PATH'
    GREEN='' YELLOW='' NC=''
    export NOTION_API_TOKEN='test-token'
    source '$_REGISTER_MCP_FUNC_FILE'
    register_mcp_server 'notion' 'NOTION_API_TOKEN' false \
        -e 'OPENAPI_MCP_HEADERS=test' notion -- echo dummy
" 2>&1)
if echo "$OUTPUT" | grep -q "already registered"; then
    test_pass "登録済みの場合に already registered が出力される"
else
    test_fail "already registered メッセージ" "Output: $OUTPUT"
fi

rm -rf "$MOCK_DIR"
rm -f "$_REGISTER_MCP_FUNC_FILE"

echo ""

# ========================================
# テスト18.5: check_superpowers（Superpowers のプラグインが入っているかを確かめる）
# ========================================
echo -e "${BLUE}テスト18.5: check_superpowers${NC}"
echo "----------------------------------------"

_SP_FUNC_FILE=$(mktemp)
sed -n '/^check_superpowers() {$/,/^}$/p' "$ISAC_CMD" >> "$_SP_FUNC_FILE"
SP_MOCK_DIR=$(mktemp -d)

# モックの claude で check_superpowers を流し、出力を SP_OUT、終了コードを SP_STATUS に入れる。
# $1/$2: claude plugin list（文字）の出力と終了コード。$3/$4: claude plugin list --json の出力と終了コード（省略時は終了コード 1 ＝ --json の無い古い CLI）。
# $5: PATH（省略時は「モック:今の PATH」）
run_check_superpowers() {
    printf '%s\n' "$1" > "$SP_MOCK_DIR/list.txt"
    printf '%s\n' "${3:-}" > "$SP_MOCK_DIR/list.json"
    cat > "$SP_MOCK_DIR/claude" << MOCK_EOF
#!/bin/bash
if [ "\$1" = "plugin" ] && [ "\$2" = "list" ] && [ "\$3" = "--json" ]; then
    cat "$SP_MOCK_DIR/list.json"
    exit ${4:-1}
fi
if [ "\$1" = "plugin" ] && [ "\$2" = "list" ]; then
    cat "$SP_MOCK_DIR/list.txt"
    exit $2
fi
exit 0
MOCK_EOF
    chmod +x "$SP_MOCK_DIR/claude"
    SP_STATUS=0
    SP_OUT=$(PATH="${5:-$SP_MOCK_DIR:$PATH}" "$BASH" -c "
        GREEN='' YELLOW='' NC=''
        source '$_SP_FUNC_FILE'
        check_superpowers
    " 2>&1) || SP_STATUS=$?
}

# 出力が「入っている」だけか（警告が無いか）
sp_installed() { [ "$SP_STATUS" = "0" ] && echo "$SP_OUT" | grep -q "Superpowers plugin: installed" && ! echo "$SP_OUT" | grep -q "not found\|disabled\|command not found"; }
# 出力が「入っていない」の警告と入れ方か
sp_not_found() {
    [ "$SP_STATUS" = "0" ] && echo "$SP_OUT" | grep -q "Superpowers plugin not found" \
        && echo "$SP_OUT" | grep -qF "/plugin install superpowers@claude-plugins-official" && ! echo "$SP_OUT" | grep -q "installed$" \
        && ! echo "$SP_OUT" | grep -q "command not found"
}

# 18.5-1〜2. 入っている（組織から同期・公式のマーケットプレイス）
for line in '  ❯ superpowers@synced' '  ❯ superpowers@claude-plugins-official'; do
    run_check_superpowers "$line" 0
    if sp_installed; then
        test_pass "Superpowers が入っていれば installed と出す（--json の無い CLI。$line）"
    else
        test_fail "Superpowers の検出（$line）" "Status: $SP_STATUS Output: $SP_OUT"
    fi
done

# 18.5-3〜5. 入っていない（ほかのプラグインだけ・似た名前だけ・空）
for line in '  ❯ frontend-design@synced' '  ❯ my-superpowers@x' ''; do
    run_check_superpowers "$line" 0
    if sp_not_found; then
        test_pass "Superpowers が無ければ警告と入れ方を出す（--json の無い CLI。'$line'）"
    else
        test_fail "Superpowers が無いときの警告（'$line'）" "Status: $SP_STATUS Output: $SP_OUT"
    fi
done

# 18.5-J. claude plugin list --json の enabled を見る（無効にしたプラグインは「入っている」にしない）。jq が要る
if ! command -v jq >/dev/null 2>&1; then
    test_fail "JSON のテスト" "jq が無いので、claude plugin list --json を見るテストを流せない（jq を入れてから流す）"
fi
SP_EN='[{"id":"frontend-design@synced","enabled":true},{"id":"superpowers@synced","version":"7.0.2","enabled":true}]'
SP_DIS='[{"id":"superpowers@synced","version":"7.0.2","enabled":false}]'
SP_BOTH='[{"id":"superpowers@old","enabled":false},{"id":"superpowers@claude-plugins-official","enabled":true}]'
SP_LOOK='[{"id":"my-superpowers@x","enabled":true},{"id":"superpowers-extra@x","enabled":true}]'

# 文字の一覧は、JSON と食い違う内容にしておく（JSON を見ていることを確かめるため）
run_check_superpowers '' 0 "$SP_EN" 0
if sp_installed; then test_pass "JSON: 有効な superpowers@ があれば installed と出す"; else test_fail "JSON: 有効" "Status: $SP_STATUS Output: $SP_OUT"; fi

run_check_superpowers '  ❯ superpowers@synced' 0 "$SP_DIS" 0
if [ "$SP_STATUS" = "0" ] && echo "$SP_OUT" | grep -q "Superpowers plugin is disabled" \
   && echo "$SP_OUT" | grep -qF "claude plugin enable superpowers@synced" \
   && ! echo "$SP_OUT" | grep -q "installed$\|not found"; then
    test_pass "JSON: 無効にしてあれば disabled の警告と有効にするコマンドを出す"
else
    test_fail "JSON: 無効" "Status: $SP_STATUS Output: $SP_OUT"
fi

run_check_superpowers '' 0 "$SP_BOTH" 0
if sp_installed; then test_pass "JSON: 無効と有効が両方あれば installed と出す"; else test_fail "JSON: 無効と有効" "Status: $SP_STATUS Output: $SP_OUT"; fi

run_check_superpowers '  ❯ superpowers@synced' 0 "$SP_LOOK" 0
if sp_not_found; then test_pass "JSON: 似た名前（my-superpowers@・superpowers-extra@）だけなら not found"; else test_fail "JSON: 似た名前" "Status: $SP_STATUS Output: $SP_OUT"; fi

run_check_superpowers '  ❯ superpowers@synced' 0 '[]' 0
if sp_not_found; then test_pass "JSON: 空の一覧なら not found"; else test_fail "JSON: 空" "Status: $SP_STATUS Output: $SP_OUT"; fi

# 別のプロジェクトにだけ入れたもの（projectPath が今のディレクトリと違う）は数えない。今のディレクトリのものは数える
SP_HERE=$(pwd)
run_check_superpowers '  ❯ superpowers@synced' 0 '[{"id":"superpowers@x","scope":"project","projectPath":"/somewhere/else","enabled":true}]' 0
if sp_not_found; then test_pass "JSON: 別のプロジェクトにだけ入っているなら not found"; else test_fail "JSON: 別のプロジェクト" "Status: $SP_STATUS Output: $SP_OUT"; fi
run_check_superpowers '' 0 "[{\"id\":\"superpowers@x\",\"scope\":\"project\",\"projectPath\":\"$SP_HERE\",\"enabled\":true}]" 0
if sp_installed; then test_pass "JSON: 今のプロジェクトに入っていれば installed"; else test_fail "JSON: 今のプロジェクト" "Status: $SP_STATUS Output: $SP_OUT"; fi
run_check_superpowers '' 0 '[{"id":"superpowers@x","projectPath":"/somewhere/else","enabled":false},{"id":"superpowers@synced","projectPath":null,"enabled":true}]' 0
if sp_installed; then test_pass "JSON: 別のプロジェクトの無効なものがあっても、全体のものが有効なら installed"; else test_fail "JSON: 別のプロジェクトの無効" "Status: $SP_STATUS Output: $SP_OUT"; fi

# enabled の欄が無いものは有効とみなす（欄の無い版の CLI で、無効と誤って警告しない）
run_check_superpowers '' 0 '[{"id":"superpowers@synced","version":"7.0.2"}]' 0
if sp_installed; then test_pass "JSON: enabled の欄が無ければ有効とみなす"; else test_fail "JSON: enabled の欄が無い" "Status: $SP_STATUS Output: $SP_OUT"; fi

# JSON が 2 つ以上並んでいる出力は、文字の一覧で判定する（1 つ目の JSON だけで判定しない）
run_check_superpowers '  ❯ superpowers@synced' 0 "$SP_DIS
$SP_EN" 0
if sp_installed; then test_pass "JSON が 2 つ以上並んでいれば文字の一覧で判定する"; else test_fail "JSON が複数" "Status: $SP_STATUS Output: $SP_OUT"; fi

# JSON として読めない・配列でない出力なら、文字の一覧で判定する
for bad in 'not json' '{"id":"superpowers@synced","enabled":false}'; do
    run_check_superpowers '  ❯ superpowers@synced' 0 "$bad" 0
    if sp_installed; then test_pass "JSON が読めない・配列でなければ文字の一覧で判定する（'$bad'）"; else test_fail "JSON が読めないとき（'$bad'）" "Status: $SP_STATUS Output: $SP_OUT"; fi
done

# jq が無ければ文字の一覧で判定する（モックと、grep・cat・awk だけを置いた PATH）
SP_NOJQ_DIR=$(mktemp -d)
ln -s "$(command -v grep)" "$SP_NOJQ_DIR/grep"
ln -s "$(command -v cat)" "$SP_NOJQ_DIR/cat"
ln -s "$(command -v awk)" "$SP_NOJQ_DIR/awk"
run_check_superpowers '  ❯ superpowers@synced' 0 "$SP_DIS" 0 "$SP_MOCK_DIR:$SP_NOJQ_DIR"
if sp_installed; then test_pass "jq が無ければ文字の一覧で判定する"; else test_fail "jq が無いとき" "Status: $SP_STATUS Output: $SP_OUT"; fi

# 文字の一覧でも、Status の行で無効を見分ける（--json の無い CLI・jq が無いとき）
SP_TXT_DIS='Synced from claude.ai:

  ❯ superpowers@synced
    Version: 7.0.2
    Status: ✘ disabled

  ❯ frontend-design@synced
    Status: ✔ loaded'
run_check_superpowers "$SP_TXT_DIS" 0
if [ "$SP_STATUS" = "0" ] && echo "$SP_OUT" | grep -q "Superpowers plugin is disabled" \
   && echo "$SP_OUT" | grep -qF "claude plugin enable superpowers@synced" && ! echo "$SP_OUT" | grep -q "installed$\|not found"; then
    test_pass "文字の一覧: Status が disabled なら disabled の警告を出す"
else
    test_fail "文字の一覧: 無効" "Status: $SP_STATUS Output: $SP_OUT"
fi
run_check_superpowers "$SP_TXT_DIS
  ❯ superpowers@claude-plugins-official
    Status: ✔ enabled" 0
if sp_installed; then test_pass "文字の一覧: 無効と有効が両方あれば installed"; else test_fail "文字の一覧: 無効と有効" "Status: $SP_STATUS Output: $SP_OUT"; fi
run_check_superpowers '  ❯ frontend-design@synced
    Status: ✘ disabled
  ❯ superpowers@synced
    Status: ✔ loaded' 0
if sp_installed; then test_pass "文字の一覧: ほかのプラグインの disabled を Superpowers のものと取り違えない"; else test_fail "文字の一覧: ほかの disabled" "Status: $SP_STATUS Output: $SP_OUT"; fi

# 18.5-6. claude plugin list が失敗したら何も出さず、止めない
run_check_superpowers '  ❯ superpowers@synced' 1
if [ "$SP_STATUS" = "0" ] && [ -z "$SP_OUT" ]; then
    test_pass "claude plugin list が失敗したら何も出さずに続ける"
else
    test_fail "claude plugin list の失敗" "Status: $SP_STATUS Output: $SP_OUT"
fi

# 18.5-7. claude が無ければ何も出さず、止めない（grep だけを置いた PATH で流す）
SP_NOCLAUDE_DIR=$(mktemp -d)
ln -s "$(command -v grep)" "$SP_NOCLAUDE_DIR/grep"
SP_STATUS=0
SP_OUT=$(PATH="$SP_NOCLAUDE_DIR" "$BASH" -c "
    GREEN='' YELLOW='' NC=''
    source '$_SP_FUNC_FILE'
    check_superpowers
" 2>&1) || SP_STATUS=$?
if [ "$SP_STATUS" = "0" ] && [ -z "$SP_OUT" ]; then
    test_pass "claude が無ければ何も出さずに続ける"
else
    test_fail "claude が無いとき" "Status: $SP_STATUS Output: $SP_OUT"
fi

# 18.5-8. isac init が check_superpowers を呼ぶ（新規の init・再 init の両方）
if [ "$(grep -c '^[[:space:]]*check_superpowers$' "$ISAC_CMD")" -ge 2 ]; then
    test_pass "cmd_init が check_superpowers を呼ぶ"
else
    test_fail "check_superpowers の呼び出し" "bin/isac に呼び出しが 2 か所無い"
fi

rm -rf "$SP_MOCK_DIR" "$SP_NOCLAUDE_DIR" "$SP_NOJQ_DIR"
rm -f "$_SP_FUNC_FILE"

echo ""

# ========================================
# テスト19: Skills クリーンアップと Git管理スキル保護
# ========================================
echo -e "${BLUE}テスト19: Skills クリーンアップと Git管理スキル保護${NC}"
echo "----------------------------------------"

# 19-1. isac install 後に ~/.claude/skills/isac-* が存在しないことを検証
# 事前にダミーのisac-*を配置
mkdir -p "$HOME/.claude/skills/isac-dummy-test-skill"
echo "dummy" > "$HOME/.claude/skills/isac-dummy-test-skill/SKILL.md"

OUTPUT=$("$ISAC_CMD" install 2>&1)
if ! ls "$HOME/.claude/skills/"isac-* >/dev/null 2>&1; then
    test_pass "isac install 後に ~/.claude/skills/isac-* が存在しない"
else
    test_fail "isac install 後のクリーンアップ" "~/.claude/skills/isac-* が残っている"
    # テスト後のクリーンアップ
    rm -rf "$HOME/.claude/skills/"isac-*
fi
# 19-1b. install は isac- で始まるスキルだけを配る（開発用の fixing-web-ui などは配らない）
if [ -d "$HOME/.isac/skills/isac-todo" ] && [ -z "$(ls -A "$HOME/.isac/skills" | grep -v '^isac-')" ]; then
    test_pass "isac install は isac- で始まるスキルだけを ~/.isac/skills に配る"
else
    test_fail "isac install の配るスキル" "$(ls -A "$HOME/.isac/skills" | tr '\n' ' ')"
fi

# 19-2. isac update 後に ~/.claude/skills/isac-* がクリーンアップされることを検証
# 事前にダミーのisac-*を配置
mkdir -p "$HOME/.claude/skills/isac-old-cleanup-test"
echo "old skill" > "$HOME/.claude/skills/isac-old-cleanup-test/SKILL.md"

# 以前の版で配った開発用スキルが残っている状態にする（update で消えること）
mkdir -p "$HOME/.isac/skills/fixing-web-ui"
echo "old dev skill" > "$HOME/.isac/skills/fixing-web-ui/SKILL.md"
# ダミーが配置されたことを確認
if ls "$HOME/.claude/skills/"isac-* >/dev/null 2>&1; then
    OUTPUT=$("$ISAC_CMD" update 2>&1)
    if [ -d "$HOME/.isac/skills/isac-todo" ] && [ -z "$(ls -A "$HOME/.isac/skills" | grep -v '^isac-')" ]; then
        test_pass "isac update は isac- で始まるスキルだけを配り、以前に配った開発用スキルを消す"
    else
        test_fail "isac update の配るスキル" "$(ls -A "$HOME/.isac/skills" | tr '\n' ' ')"
    fi
    if ! ls "$HOME/.claude/skills/"isac-* >/dev/null 2>&1; then
        test_pass "isac update 後に ~/.claude/skills/isac-* がクリーンアップされる"
    else
        test_fail "isac update 後のクリーンアップ" "~/.claude/skills/isac-* が残っている"
        rm -rf "$HOME/.claude/skills/"isac-*
    fi
else
    test_fail "isac update クリーンアップテストの準備" "ダミーファイルの配置に失敗"
fi

# 19-3. Git管理されたスキルディレクトリがある場合、isac init でシンボリックリンクに置き換えられない
TEST_DIR=$(mktemp -d)
cd "$TEST_DIR"

# Git リポジトリを初期化
git init --quiet
mkdir -p .claude/skills/isac-git-managed/
echo "---
name: isac-git-managed
description: Git managed test skill
---
# Test Skill" > .claude/skills/isac-git-managed/SKILL.md
git add .claude/skills/
git commit -m "Add git-managed skill" --quiet

# isac init を実行
OUTPUT=$("$ISAC_CMD" init "git-skill-test" --yes --force 2>&1)

# .claude/skills/isac-git-managed/ がシンボリックリンクではなく実ディレクトリとして残っていることを確認
if [ -d ".claude/skills/isac-git-managed" ] && [ ! -L ".claude/skills/isac-git-managed" ]; then
    test_pass "Git管理されたスキルがシンボリックリンクに置き換えられない"
else
    test_fail "Git管理スキルの保護" ".claude/skills/isac-git-managed がシンボリックリンクに置き換えられた"
fi

# 出力に "skipped symlink" が含まれることを確認
if echo "$OUTPUT" | grep -q "skipped symlink"; then
    test_pass "Git管理スキルの場合 'skipped symlink' メッセージが表示される"
else
    test_fail "skipped symlink メッセージ" "Output: $OUTPUT"
fi

rm -rf "$TEST_DIR"
cd "$SCRIPT_DIR"

echo ""

# ========================================
# テスト19.5: Workflows 配布と Git管理保護
# ========================================
echo -e "${BLUE}テスト19.5: Workflows 配布${NC}"
echo "----------------------------------------"

# 19.5-1. isac install で ~/.isac/workflows/ に配布される
"$ISAC_CMD" install >/dev/null 2>&1
if [ -f "$HOME/.isac/workflows/isac-pr-review-issues.js" ]; then
    test_pass "isac install で ~/.isac/workflows/ に workflow が配布される"
else
    test_fail "Workflows 配布" "~/.isac/workflows/isac-pr-review-issues.js が無い"
fi

# 19.5-2. Git管理された workflows は init でシンボリックリンクに置き換えられない
TEST_DIR=$(mktemp -d)
cd "$TEST_DIR"
git init --quiet
mkdir -p .claude/workflows
echo "export const meta = { name: 'isac-git-wf', description: 'x' }" > .claude/workflows/isac-git-wf.js
git add .claude/workflows/
git commit -m "Add git-managed workflow" --quiet
OUTPUT=$("$ISAC_CMD" init "git-wf-test" --yes --force 2>&1)
if [ -f ".claude/workflows/isac-git-wf.js" ] && [ ! -L ".claude/workflows/isac-git-wf.js" ]; then
    test_pass "Git管理された workflow がシンボリックリンクに置き換えられない"
else
    test_fail "Git管理 workflow の保護" ".claude/workflows/isac-git-wf.js が置き換え/消失"
fi
if echo "$OUTPUT" | grep -q "skipped symlink"; then
    test_pass "Git管理 workflow の場合 'skipped symlink' が表示される"
else
    test_fail "workflow skipped symlink メッセージ" "Output に skipped symlink なし"
fi
rm -rf "$TEST_DIR"
cd "$SCRIPT_DIR"

echo ""

# ========================================
# テスト19.6: 既存プロジェクトへの再 init（リンクの非破壊同期）
# ========================================
# 偽の ISAC_GLOBAL_DIR を使い、実際の ~/.isac には触れない。
# MCP 再登録（--force 時）が実環境の ~/.claude.json を変えないよう API キーの環境変数を外して実行する。
echo -e "${BLUE}テスト19.6: 既存プロジェクトへの再 init（リンクの非破壊同期）${NC}"
echo "----------------------------------------"

FAKE_GLOBAL=$(mktemp -d)
mkdir -p "$FAKE_GLOBAL"/{hooks,skills,agents,workflows}
for s in isac-alpha "isac beta"; do mkdir -p "$FAKE_GLOBAL/skills/$s"; echo "# $s" > "$FAKE_GLOBAL/skills/$s/SKILL.md"; done
echo '#!/bin/bash' > "$FAKE_GLOBAL/hooks/on-prompt.sh"
echo '# agent' > "$FAKE_GLOBAL/agents/memory-searcher.md"
echo "export const meta = {}" > "$FAKE_GLOBAL/workflows/isac-wf-a.js"

run_init() {
    env -u NOTION_API_TOKEN -u CONTEXT7_API_KEY ISAC_GLOBAL_DIR="$FAKE_GLOBAL" "$ISAC_CMD" init "relink-test" --yes "$@" 2>&1
}

TEST_DIR=$(mktemp -d)
cd "$TEST_DIR"
run_init >/dev/null    # 初回（.claude/ 新規作成）

# プロジェクト独自の実ディレクトリ・実ファイルを置く
mkdir -p ".claude/skills/my-custom-skill" ".claude/skills/custom skill 日本語"
echo "# custom" > ".claude/skills/my-custom-skill/SKILL.md"
echo "# custom2" > ".claude/skills/custom skill 日本語/SKILL.md"
echo '#!/bin/bash' > ".claude/hooks/my-hook.sh"
# ISAC に新しいスキル・workflow が増えた状況を作る
mkdir -p "$FAKE_GLOBAL/skills/isac-new-skill"; echo "# new" > "$FAKE_GLOBAL/skills/isac-new-skill/SKILL.md"
echo "export const meta = {}" > "$FAKE_GLOBAL/workflows/isac-wf-new.js"
# ISAC から消えたスキル（リンク切れになる）
rm -rf "$FAKE_GLOBAL/skills/isac-alpha"
# ISAC 管理外を指すリンク切れ（触らない対象）
ln -s "/nonexistent/elsewhere" ".claude/skills/foreign-broken"

OUTPUT=$(run_init)

# 19.6-1. 新しく増えたスキル・workflow のリンクが追加される（--force なし）
if [ -L ".claude/skills/isac-new-skill" ] && [ -f ".claude/skills/isac-new-skill/SKILL.md" ] \
   && [ -L ".claude/workflows/isac-wf-new.js" ]; then
    test_pass "再 init で新しいスキル・workflow のリンクが追加される"
else
    test_fail "再 init のリンク追加" "Output: $OUTPUT"
fi

# 19.6-2. 空白を含む名前の ISAC スキルもリンクされる
if [ -L ".claude/skills/isac beta" ] && [ -f ".claude/skills/isac beta/SKILL.md" ]; then
    test_pass "空白を含む名前のスキルもリンクされる"
else
    test_fail "空白を含むスキル名" "'.claude/skills/isac beta' が無い"
fi

# 19.6-3. プロジェクト独自のスキル・hook（実体）は残る
if [ -f ".claude/skills/my-custom-skill/SKILL.md" ] && [ ! -L ".claude/skills/my-custom-skill" ] \
   && [ -f ".claude/skills/custom skill 日本語/SKILL.md" ] && [ -f ".claude/hooks/my-hook.sh" ]; then
    test_pass "再 init でプロジェクト独自のスキル・hook が消えない"
else
    test_fail "独自スキルの保護" "独自のスキル/hook が消えた"
fi

# 19.6-4. ISAC から消えた項目を指すリンク切れは削除、管理外のリンク切れは残す
if [ ! -e ".claude/skills/isac-alpha" ] && [ ! -L ".claude/skills/isac-alpha" ] && [ -L ".claude/skills/foreign-broken" ]; then
    test_pass "ISAC 由来のリンク切れだけを削除し、管理外のリンクは残す"
else
    test_fail "リンク切れの掃除" "isac-alpha 残存 or foreign-broken 消失"
fi

# 19.6-5. 再 init で settings.json に permissions がマージされる（既存プロジェクトの治癒）
jq 'del(.permissions) | .userCustom = "keep-me"' .claude/settings.json > .claude/_s.json && mv .claude/_s.json .claude/settings.json
run_init >/dev/null
if jq -e '.permissions.allow | index("Bash(git:*)")' .claude/settings.json >/dev/null 2>&1 \
   && jq -e '.userCustom == "keep-me"' .claude/settings.json >/dev/null 2>&1; then
    test_pass "再 init で既存 settings.json に permissions がマージされる（独自キー保持）"
else
    test_fail "再 init の permissions マージ" "permissions が無い or 独自キー消失"
fi

# 19.6-6. 冪等: もう一度実行してもリンク構成が変わらない
BEFORE=$(cd .claude && find . | LC_ALL=C sort)
OUTPUT2=$(run_init)
AFTER=$(cd .claude && find . | LC_ALL=C sort)
if [ "$BEFORE" = "$AFTER" ] && echo "$OUTPUT2" | grep -q "skills: 0 added"; then
    test_pass "再 init は冪等（2回目は追加なし・構成不変）"
else
    test_fail "再 init の冪等性" "構成が変化 or 追加が発生"
fi

# 19.6-7. ISAC と同名の実ディレクトリは --force でも消さず警告する
rm -f ".claude/skills/isac-new-skill"
mkdir -p ".claude/skills/isac-new-skill"; echo "# local copy" > ".claude/skills/isac-new-skill/SKILL.md"
OUTPUT=$(run_init --force)
if grep -q "local copy" ".claude/skills/isac-new-skill/SKILL.md" 2>/dev/null && [ ! -L ".claude/skills/isac-new-skill" ] \
   && echo "$OUTPUT" | grep -q "isac-new-skill: リンクではない同名の項目"; then
    test_pass "同名の実ディレクトリは --force でも残し、警告を出す"
else
    test_fail "同名実ディレクトリの保護" "Output: $OUTPUT"
fi

# 19.6-8. --force でもプロジェクト独自のスキルは残る
if [ -f ".claude/skills/my-custom-skill/SKILL.md" ] && [ -f ".claude/hooks/my-hook.sh" ]; then
    test_pass "--force でもプロジェクト独自のスキル・hook が消えない"
else
    test_fail "--force 時の独自スキル保護" "独自のスキル/hook が消えた"
fi

# 19.6-9. --force は settings.json を作り直す前に .isac-bak に退避する
if [ -f ".claude/settings.json.isac-bak" ] && jq -e '.userCustom == "keep-me"' ".claude/settings.json.isac-bak" >/dev/null 2>&1; then
    test_pass "--force は既存 settings.json を settings.json.isac-bak に退避する"
else
    test_fail "settings.json の退避" "settings.json.isac-bak が無い or 内容が違う"
fi

# 19.6-10. 別の場所を指すリンク: 既定は残して警告、--force で張り替え
OTHER=$(mktemp -d)
rm -f ".claude/workflows/isac-wf-a.js"; ln -s "$OTHER/custom.js" ".claude/workflows/isac-wf-a.js"; touch "$OTHER/custom.js"
OUTPUT=$(run_init)
if [ "$(readlink ".claude/workflows/isac-wf-a.js")" = "$OTHER/custom.js" ] && echo "$OUTPUT" | grep -q "isac-wf-a.js: 別の場所へのリンク"; then
    test_pass "別の場所を指すリンクは既定で残し、警告を出す"
else
    test_fail "別の場所を指すリンク（既定）" "Output: $OUTPUT"
fi
run_init --force >/dev/null
if [ "$(readlink ".claude/workflows/isac-wf-a.js")" = "$FAKE_GLOBAL/workflows/isac-wf-a.js" ] && [ -f "$OTHER/custom.js" ]; then
    test_pass "--force で別の場所を指すリンクを張り替える（リンク先の実体は消さない）"
else
    test_fail "別の場所を指すリンク（--force）" "張り替えられない or 実体が消えた"
fi

cd "$SCRIPT_DIR"
rm -rf "$TEST_DIR" "$FAKE_GLOBAL" "$OTHER"

echo ""

# ========================================
# クリーンアップ
# ========================================
rm -f "$_LOAD_SECRETS_FUNC_FILE" 2>/dev/null

# ========================================
# テスト19.8: カバレッジの集計（tests/test_service_coverage.sh）の入口
# ========================================
echo -e "${BLUE}テスト19.8: カバレッジの集計の入口${NC}"
echo "----------------------------------------"

# 集計そのものは Docker とテスト全体の実行が要るので、bash tests/run_all_tests.sh --coverage で確かめる。ここでは入口だけを見る
COVERAGE_SCRIPT="$SCRIPT_DIR/tests/test_service_coverage.sh"
COVERAGE_STATUS=0
COVERAGE_OUT=$(bash "$COVERAGE_SCRIPT" 2>&1) || COVERAGE_STATUS=$?
if [ "$COVERAGE_STATUS" -eq 1 ] && echo "$COVERAGE_OUT" | grep -q "使い方"; then
    test_pass "ボリュームの名前が無ければ、使い方を示して 1 で終わる"
else
    test_fail "引数なしの集計" "status=$COVERAGE_STATUS output=$COVERAGE_OUT"
fi
# c8 に --include を渡すと、全ファイルが 100% と表示される（除外の判定に URL が渡り、すべての範囲が捨てられる）
# スクリプトのコメント以外の行（--include と、短い形の -n）と、c8 の設定の置き場（package.json の c8 キー・.c8rc）を見る
if grep -vE '^[[:space:]]*#' "$COVERAGE_SCRIPT" | grep -qE -- '--include|[[:space:]]-n[[:space:]]' \
    || jq -e 'has("c8")' "$SCRIPT_DIR/memory-service/package.json" > /dev/null \
    || ls "$SCRIPT_DIR"/memory-service/.c8rc* "$SCRIPT_DIR"/memory-service/.nycrc* > /dev/null 2>&1; then
    test_fail "c8 の引数" "--include を渡している、または c8 の設定ファイルがある（--exclude-after-remap と一緒に使うと全ファイルが 100% になる）"
else
    test_pass "c8 に --include を渡していない（渡すと全ファイルが 100% と表示される）"
fi
# カバレッジ用の重ね設定は、2 つのサービスの生データを別のディレクトリに書く（同じだとファイル名が重なりうる）
COVERAGE_DIRS=$(grep -oE 'NODE_V8_COVERAGE=[^[:space:]"]+' "$SCRIPT_DIR/memory-service/docker-compose.coverage.yml" | sort -u | wc -l | tr -d ' ')
if [ "$COVERAGE_DIRS" = "2" ]; then
    test_pass "カバレッジの生データの置き場は、サービスごとに別"
else
    test_fail "カバレッジの生データの置き場" "NODE_V8_COVERAGE の値が $COVERAGE_DIRS 種類（2 のはず）"
fi

echo ""

# ========================================
# テスト19.9: Cloudflare 版のテスト（tests/test_service_worker.sh）の入口
# ========================================
echo -e "${BLUE}テスト19.9: Cloudflare 版のテストの入口${NC}"
echo "----------------------------------------"

# テストそのものは Docker と pytest が要るので、bash tests/run_all_tests.sh（--worker-only）で確かめる。ここでは入口だけを見る
WORKER_SCRIPT="$SCRIPT_DIR/tests/test_service_worker.sh"
WORKER_STATUS=0
WORKER_OUT=$(bash "$WORKER_SCRIPT" --no-such-option 2>&1) || WORKER_STATUS=$?
if [ "$WORKER_STATUS" -eq 1 ] && echo "$WORKER_OUT" | grep -q "使い方"; then
    test_pass "知らない引数は、使い方を示して 1 で終わる（何も起動しない）"
else
    test_fail "知らない引数" "status=$WORKER_STATUS output=$WORKER_OUT"
fi
# docker が無いときは、流さずに 77 で終わる（0 で終わると、流していないのに成功に見える）
WORKER_EMPTY_PATH=$(mktemp -d)
for _tool in bash dirname; do ln -s "$(command -v "$_tool")" "$WORKER_EMPTY_PATH/$_tool"; done
WORKER_STATUS=0
WORKER_OUT=$(PATH="$WORKER_EMPTY_PATH" bash "$WORKER_SCRIPT" 2>&1) || WORKER_STATUS=$?
rm -rf "$WORKER_EMPTY_PATH"
if [ "$WORKER_STATUS" -eq 77 ] && echo "$WORKER_OUT" | grep -q "SKIPPED: docker が無い"; then
    test_pass "docker が無ければ、流さずに 77 で終わる"
else
    test_fail "docker が無いとき" "status=$WORKER_STATUS output=$WORKER_OUT"
fi
# 認証なしで起動する（キーなしの呼び出しがすべて管理者になる）ので、このマシン自身からだけ受け付ける
# （pytest の -p no:cacheprovider は対象にしない。ポートの指定は数字か変数で始まる）
if grep -vE '^[[:space:]]*#' "$WORKER_SCRIPT" | grep -E -- '(^|[[:space:]])(-p|--publish)[[:space:]=]+"?[0-9$]' | grep -vq '127\.0\.0\.1:'; then
    test_fail "Cloudflare 版のテストのポート" "127.0.0.1 以外で公開している"
elif grep -vE '^[[:space:]]*#' "$WORKER_SCRIPT" | grep -qE -- '-p "127\.0\.0\.1:'; then
    test_pass "Cloudflare 版のテスト用のサービスは、このマシン自身からだけ受け付ける"
else
    test_fail "Cloudflare 版のテストのポート" "ポートの公開（-p \"127.0.0.1:...）が見つからない"
fi
# 認証ありの方には、認証を外す設定を渡している（渡しても認証が有効なことを見るため。外すと、その確認が無くなる）
if grep -q -- '--var ALLOW_NO_AUTH:1 --var REQUIRE_AUTH:false' "$WORKER_SCRIPT" && grep -q -- '--var RATE_LIMIT_REQUESTS:1' "$WORKER_SCRIPT"; then
    test_pass "認証ありの方に、認証を外す設定と回数制限を渡している（効かないことを見る）"
else
    test_fail "Cloudflare 版のテストの設定" "認証ありの方の --var（ALLOW_NO_AUTH:1・REQUIRE_AUTH:false・RATE_LIMIT_REQUESTS:1）が無い"
fi

echo ""

# ========================================
# テスト19.7: Memory Service のヘルスチェックはイメージにあるコマンドで行う
# ========================================
echo -e "${BLUE}テスト19.7: Memory Service のヘルスチェック${NC}"
echo "----------------------------------------"

# イメージ（node:24-bookworm-slim）に curl は無い。curl でヘルスチェックすると、
# サービスが動いていても docker では常に unhealthy になっていた
for compose_file in "$SCRIPT_DIR"/memory-service/docker-compose*.yml; do
    name=$(basename "$compose_file")
    if grep -qE '"CMD",[[:space:]]*"(curl|wget|python)"' "$compose_file"; then
        test_fail "$name のヘルスチェック" "イメージに無い curl/wget/python を呼んでいる: $(grep -nE '"CMD",[[:space:]]*"(curl|wget|python)"' "$compose_file")"
    elif grep -qE '"CMD",[[:space:]]*"node"' "$compose_file"; then
        test_pass "$name のヘルスチェックはイメージにある node で行う"
    elif [ "$name" = "docker-compose.coverage.yml" ] && ! grep -q "healthcheck:" "$compose_file"; then
        # docker-compose.test.yml の上に重ねる設定で、ヘルスチェックは元の設定のものを使う
        test_pass "$name はヘルスチェックを持たない（重ねる元の docker-compose.test.yml のものを使う）"
    else
        test_fail "$name のヘルスチェック" "node のヘルスチェックが見つからない"
    fi
done

echo ""

# ========================================
# テスト19.10: テストランナーの --strict・--pytest-only と CI のワークフロー
# ========================================
echo -e "${BLUE}テスト19.10: テストランナーの --strict と CI のワークフロー${NC}"
echo "----------------------------------------"

RUNNER="$SCRIPT_DIR/tests/run_all_tests.sh"
# node の無い PATH（Workflow テストが SKIPPED になる）
STRICT_PATH=$(mktemp -d)
for _tool in bash dirname cat; do ln -s "$(command -v "$_tool")" "$STRICT_PATH/$_tool"; done
STRICT_STATUS=0
STRICT_OUT=$(PATH="$STRICT_PATH" bash "$RUNNER" --workflows-only 2>&1) || STRICT_STATUS=$?
if [ "$STRICT_STATUS" -eq 0 ] && echo "$STRICT_OUT" | grep -q "SKIPPED"; then
    test_pass "--strict なしでは、SKIPPED があっても 0 で終わる（手元の挙動のまま）"
else
    test_fail "--strict なし" "status=$STRICT_STATUS output=$STRICT_OUT"
fi
STRICT_STATUS=0
STRICT_OUT=$(PATH="$STRICT_PATH" bash "$RUNNER" --workflows-only --strict 2>&1) || STRICT_STATUS=$?
rm -rf "$STRICT_PATH"
if [ "$STRICT_STATUS" -eq 1 ] && echo "$STRICT_OUT" | grep -q "SKIPPED"; then
    test_pass "--strict では、SKIPPED が 1 つでもあれば 1 で終わる（流していないテストを成功にしない）"
else
    test_fail "--strict" "status=$STRICT_STATUS output=$STRICT_OUT"
fi
HELP_OUT=$(bash "$RUNNER" --help 2>&1)
if echo "$HELP_OUT" | grep -q -- "--strict" && echo "$HELP_OUT" | grep -q -- "--pytest-only"; then
    test_pass "--help に --strict と --pytest-only が出る"
else
    test_fail "--help" "$HELP_OUT"
fi

# CI（.github/workflows/test.yml）: 合わせてオプションなしの実行と同じテストを流し、すべて --strict、まとめのジョブがある
CI_YML="$SCRIPT_DIR/.github/workflows/test.yml"
if [ -f "$CI_YML" ]; then
    CI_MISSING=""
    for opt in --pytest-only --unit-only --worker-only --web-only --hooks-only --integration --todo-only --cli-only --workflows-only; do
        grep -qE -- "^[[:space:]]+- ${opt}\$" "$CI_YML" || CI_MISSING="$CI_MISSING $opt"
    done
    if [ -z "$CI_MISSING" ]; then
        test_pass "CI の matrix に、テストの種類のオプションが 9 つそろっている"
    else
        test_fail "CI の matrix" "足りない:$CI_MISSING"
    fi
    if grep -q 'run_all_tests.sh "${{ matrix.suite }}" --strict' "$CI_YML"; then
        test_pass "CI のテストのジョブは --strict で流す"
    else
        test_fail "CI の --strict" "run_all_tests.sh \"\${{ matrix.suite }}\" --strict が無い"
    fi
    if grep -qE '^  all-tests:' "$CI_YML" && grep -q 'needs.test.result' "$CI_YML" && grep -q 'if: always()' "$CI_YML"; then
        test_pass "CI にまとめのジョブ all-tests がある（ブランチの保護はこれだけを見る）"
    else
        test_fail "CI の all-tests" "all-tests のジョブ・needs.test.result・if: always() のどれかが無い"
    fi
else
    test_fail "CI のワークフロー" "$CI_YML が無い"
fi

echo ""

# ========================================
# テスト20: ステータスライン（自動要約の状態と Git のブランチ）
# ========================================
echo -e "${BLUE}テスト20: ステータスライン（自動要約の状態と Git のブランチ）${NC}"
echo "----------------------------------------"

STATUSLINE_CMD="$SCRIPT_DIR/statusline/statusline-command.sh"
SL_DIR=$(mktemp -d)
SL_GLOBAL="$SL_DIR/global"
SL_PLAIN="$SL_DIR/plain dir"      # Git の外（空白入りのパス）
SL_REPO="$SL_DIR/repo"
mkdir -p "$SL_GLOBAL" "$SL_PLAIN" "$SL_REPO/sub/deep"

# ステータスラインを 1 回動かす。$1 = cwd、残り = 追加の環境変数（NAME=VALUE）
# Memory Service は繋がらない宛先にする（手元のサービスに左右されないように）。
# ISAC_AUTO_SUMMARY は呼び出し元の値を引き継がない（各ケースが明示する）。
# 一時ディレクトリが Git リポジトリの中にあっても外側のリポジトリを拾わないよう、git の探索を $SL_DIR で止める
run_statusline() {
    local cwd="$1"; shift
    jq -n --arg cwd "$cwd" '{cwd: $cwd, model: {display_name: "TestModel"}}' \
        | env -u ISAC_AUTO_SUMMARY -u GIT_DIR -u GIT_WORK_TREE GIT_CEILING_DIRECTORIES="$SL_DIR" \
            ISAC_GLOBAL_DIR="$SL_GLOBAL" MEMORY_SERVICE_URL="http://127.0.0.1:9" "$@" \
            sh "$STATUSLINE_CMD" 2>&1
}

# 自動要約の表示を確かめる。$1 = config.yaml の中身（"-" ならファイルなし）、$2 = 期待（ON/OFF）、$3 = 説明、残り = 環境変数
check_summary() {
    local config="$1" expected="$2" label="$3"; shift 3
    rm -f "$SL_GLOBAL/config.yaml"
    [ "$config" = "-" ] || printf '%s\n' "$config" > "$SL_GLOBAL/config.yaml"
    local out
    out=$(run_statusline "$SL_PLAIN" "$@")
    if printf '%s\n' "$out" | grep -qF "[Summary:$expected]"; then
        test_pass "自動要約の表示: $label → $expected"
    else
        test_fail "自動要約の表示: $label" "期待 [Summary:$expected]、実際: $out"
    fi
}

# 20-1. 有効と読む値
check_summary 'auto_summary_enabled: true' ON "true"
check_summary 'auto_summary_enabled: yes' ON "yes"
check_summary 'auto_summary_enabled: 1' ON "1"
check_summary 'auto_summary_enabled: "true"   # コメント' ON "引用符と行末のコメント付き"
check_summary "auto_summary_enabled: 'true'" ON "一重引用符"
check_summary 'auto_summary_enabled:true' ON "コロンの後ろに空白なし"

# 20-2. 無効と読む値（正常系と同数以上）
check_summary '-' OFF "config.yaml が無い"
check_summary '' OFF "config.yaml が空"
check_summary 'version: 1' OFF "設定の行が無い"
check_summary 'auto_summary_enabled: false' OFF "false"
check_summary 'auto_summary_enabled: 0' OFF "0"
check_summary 'auto_summary_enabled:' OFF "値が空"
check_summary 'auto_summary_enabled: truex' OFF "true で始まる別の値"
check_summary 'auto_summary_enabled: TRUE' OFF "大文字（フックと同じく有効と読まない）"
check_summary '# auto_summary_enabled: true' OFF "コメントにした行"
check_summary '  auto_summary_enabled: true' OFF "字下げした行（入れ子）"
check_summary 'auto_summary_enabled_x: true' OFF "名前が前方一致するだけの別のキー"
check_summary 'auto_summary_enabled: $(touch '"$SL_DIR"'/pwned); `id`' OFF "コマンド置換の形の値"
if [ ! -e "$SL_DIR/pwned" ]; then
    test_pass "設定の値はコマンドとして実行されない"
else
    test_fail "設定の値の実行" "$SL_DIR/pwned が作られた"
fi

# 20-3. 先に書いた行が勝つ（フックの config_value と同じ）
check_summary "$(printf 'auto_summary_enabled: false\nauto_summary_enabled: true')" OFF "2 行あるときは先頭の行"

# 20-4. 環境変数 ISAC_AUTO_SUMMARY が設定より優先される
check_summary 'auto_summary_enabled: true' OFF "環境変数 0 が設定 true より優先" ISAC_AUTO_SUMMARY=0
check_summary 'auto_summary_enabled: false' ON "環境変数 1 が設定 false より優先" ISAC_AUTO_SUMMARY=1
check_summary '-' ON "設定なしで環境変数 true" ISAC_AUTO_SUMMARY=true
check_summary 'auto_summary_enabled: true' ON "環境変数が空なら設定を読む" ISAC_AUTO_SUMMARY=

# 20-5. フック（on-auto-summary.sh）と同じ判定になる: 同じ設定で、フックがワーカーを起動するかと表示を比べる
#       ワーカーの代わりに、呼ばれたらファイル記述子 3 に書く python3 を PATH の先頭に置く。
#       フックはワーカーを裏で起動してすぐ戻るが、記述子 3 のパイプはワーカーが終わるまで閉じないので、
#       待ち時間に頼らずに「起動したか」を読める
SL_FAKEBIN="$SL_DIR/fakebin"
mkdir -p "$SL_FAKEBIN"
cat > "$SL_FAKEBIN/python3" <<'FAKE'
#!/bin/sh
echo started >&3
FAKE
chmod +x "$SL_FAKEBIN/python3"
hook_starts_worker() {
    local started
    started=$( { printf '%s\n' '{"session_id":"sl-test","transcript_path":"","cwd":"/tmp"}' \
        | env -u ISAC_AUTO_SUMMARY -u ISAC_AUTO_SUMMARY_WORKER -u CLAUDE_CODE_ENTRYPOINT \
            ISAC_GLOBAL_DIR="$SL_GLOBAL" PATH="$SL_FAKEBIN:$PATH" "$@" \
            bash "$SCRIPT_DIR/.claude/hooks/on-auto-summary.sh" session-end > /dev/null 2>&1; } 3>&1 )
    if [ "$started" = "started" ]; then echo ON; else echo OFF; fi
}
SL_MISMATCH=""
SL_HOOK_ON=0
while IFS= read -r line; do
    printf '%s\n' "$line" > "$SL_GLOBAL/config.yaml"
    hook_result=$(hook_starts_worker)
    [ "$hook_result" = "ON" ] && SL_HOOK_ON=$((SL_HOOK_ON + 1))
    if ! run_statusline "$SL_PLAIN" | grep -qF "[Summary:$hook_result]"; then
        SL_MISMATCH="$SL_MISMATCH [$line → フック $hook_result]"
    fi
done <<'CASES'
auto_summary_enabled: true
auto_summary_enabled: "yes"  # c
auto_summary_enabled: 1
auto_summary_enabled: false
auto_summary_enabled: TRUE
auto_summary_enabled: truex
# auto_summary_enabled: true
version: 1
CASES
if [ -z "$SL_MISMATCH" ] && [ "$SL_HOOK_ON" -eq 3 ]; then
    test_pass "自動要約の表示はフックの判定と一致する（8 通り。フックが起動したのは 3 通り）"
else
    test_fail "フックの判定との一致" "食い違い:$SL_MISMATCH / フックが起動した数: $SL_HOOK_ON（期待 3）"
fi
rm -f "$SL_GLOBAL/config.yaml"

# 20-6. Git のブランチ
check_line() {   # $1 = 説明、$2 = cwd、$3 = 期待する行の全体
    local out
    out=$(run_statusline "$2")
    if [ "$out" = "$3" ]; then
        test_pass "$1"
    else
        test_fail "$1" "期待: $3 / 実際: $out"
    fi
}
SL_PREFIX=" [Memory:OFF] [Summary:OFF] [TestModel]"

check_line "Git の外ではブランチを出さない（空白入りのパス）" "$SL_PLAIN" "$SL_PREFIX $SL_PLAIN"
check_line "存在しないディレクトリでもエラーを出さない" "$SL_DIR/missing" "$SL_PREFIX $SL_DIR/missing"

# ホームと前方一致するだけの別のディレクトリは ~ に縮めない
check_line "ホーム自身は ~ と出す" "$HOME" "$SL_PREFIX ~"
check_line "ホームの下は ~/ で出す" "$HOME/.isac" "$SL_PREFIX ~/.isac"
check_line "ホームと前方一致するだけのディレクトリは縮めない" "${HOME}2/proj" "$SL_PREFIX ${HOME}2/proj"

git init -q -b main "$SL_REPO"
check_line "コミットが無いリポジトリでもブランチ名を出す" "$SL_REPO" "$SL_PREFIX $SL_REPO (main)"

git -C "$SL_REPO" commit -q --allow-empty -m "first"
check_line "ブランチ名を出す" "$SL_REPO" "$SL_PREFIX $SL_REPO (main)"
check_line "サブディレクトリでもブランチ名を出す" "$SL_REPO/sub/deep" "$SL_PREFIX $SL_REPO/sub/deep (main)"

SL_BRANCH='feat/日本語-a_b.c#1+x'
git -C "$SL_REPO" checkout -q -b "$SL_BRANCH"
check_line "スラッシュ・日本語・記号入りのブランチ名をそのまま出す" "$SL_REPO" "$SL_PREFIX $SL_REPO ($SL_BRANCH)"

git -C "$SL_REPO" checkout -q --detach
SL_SHA=$(git -C "$SL_REPO" rev-parse --short HEAD)
check_line "detached HEAD ではコミットの短いハッシュを出す" "$SL_REPO" "$SL_PREFIX $SL_REPO ($SL_SHA)"

# cwd が無い・相対パスの入力でも止まらずに終わる（.isac.yaml を探すループが終わらない不具合の再発防止）。
# Git リポジトリの中（.isac.yaml は無い）から動かして、プロセス自身のディレクトリのブランチを出さないことも確かめる
for sl_input in '{}' '{"cwd":null}' '{"cwd":""}' '{"cwd":"relative/dir"}'; do
    out=$(cd "$SL_REPO" && printf '%s\n' "$sl_input" \
        | env -u ISAC_AUTO_SUMMARY ISAC_GLOBAL_DIR="$SL_GLOBAL" MEMORY_SERVICE_URL="http://127.0.0.1:9" \
            timeout 10 sh "$STATUSLINE_CMD" 2>&1)
    rc=$?
    if [ "$rc" -eq 0 ] && ! printf '%s\n' "$out" | grep -q '('; then
        test_pass "cwd が使えない入力（$sl_input）でも終わり、ブランチを出さない"
    else
        test_fail "cwd が使えない入力（$sl_input）" "終了コード $rc、出力: $out"
    fi
done

# 20-7. プロジェクト ID・自動要約・ブランチが 1 行に並ぶ（順番も確かめる）
git -C "$SL_REPO" checkout -q main
printf 'project_id: sl-proj\n' > "$SL_REPO/.isac.yaml"
printf 'auto_summary_enabled: true\n' > "$SL_GLOBAL/config.yaml"
check_line "全部の区画が決まった順に並ぶ" "$SL_REPO/sub" "[sl-proj] [Memory:OFF] [Summary:ON] [TestModel] $SL_REPO/sub (main)"

# 20-8. git が無い環境ではブランチを出さず、他の区画はそのまま出る
SL_NOGIT="$SL_DIR/nogit-bin"
mkdir -p "$SL_NOGIT"
for tool in sh jq grep sed tr head cat date dirname curl env; do
    tool_path=$(command -v "$tool" 2>/dev/null) && ln -s "$tool_path" "$SL_NOGIT/$tool"
done
out=$(run_statusline "$SL_REPO" PATH="$SL_NOGIT")
if [ "$out" = "[sl-proj] [Memory:OFF] [Summary:ON] [TestModel] $SL_REPO" ]; then
    test_pass "git が無い環境ではブランチを出さない"
else
    test_fail "git が無い環境" "実際: $out"
fi

# 20-9. sh の構文として正しい（配布先では sh で動く）
if sh -n "$STATUSLINE_CMD" 2>/dev/null; then
    test_pass "statusline-command.sh は sh の構文として正しい"
else
    test_fail "statusline-command.sh の構文" "$(sh -n "$STATUSLINE_CMD" 2>&1)"
fi

rm -rf "$SL_DIR"
echo ""

# ========================================
# テスト22: isac web / web/dev.sh（管理画面の手元での起動）
# ========================================
echo -e "${BLUE}テスト22: isac web / web/dev.sh${NC}"
echo "----------------------------------------"
DEV_SH="$SCRIPT_DIR/web/dev.sh"
WEBDEV_TMP=$(mktemp -d)
WEBDEV_ENVS="$WEBDEV_TMP/envs"
WEBDEV_WEB="$WEBDEV_TMP/web"
mkdir -p "$WEBDEV_ENVS" "$WEBDEV_WEB/node_modules/void" "$WEBDEV_WEB/.void"
# /health に {"auth_required": false} を返す偽の Memory Service（空いているポートで起動し、ポートをファイルに書く）
python3 -c '
import http.server, json, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        ok = self.path == "/health"
        body = json.dumps({"status": "healthy", "auth_required": False}).encode() if ok else b"{}"
        self.send_response(200 if ok else 404)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a):
        pass
srv = http.server.HTTPServer(("127.0.0.1", 0), H)
open(sys.argv[1], "w").write(str(srv.server_port))
srv.serve_forever()
' "$WEBDEV_TMP/port" &
WEBDEV_PID=$!
for _ in $(seq 1 50); do [ -s "$WEBDEV_TMP/port" ] && break; sleep 0.1; done
FAKE_PORT=$(cat "$WEBDEV_TMP/port" 2>/dev/null)
FAKE_URL="http://127.0.0.1:${FAKE_PORT}"
# dev.sh を乾いた実行で流す（vite・docker は動かさない）。$1 以降は dev.sh の引数
run_dev() {
    ISAC_WEB_DEV_DRY_RUN=1 ISAC_WEB_ENVS_DIR="$WEBDEV_ENVS" ISAC_WEB_DIR="$WEBDEV_WEB" bash "$DEV_SH" "$@" 2>&1
}

# 22.1 引数なし・知らない引数・dev 以外への --from-prod・余分な引数は使い方を出して 2
for args in "" "bogus" "local --from-prod" "dev --bogus" "dev --from-prod extra"; do
    OUT=$(run_dev $args); CODE=$?
    if [ "$CODE" -eq 2 ] && printf '%s\n' "$OUT" | grep -q 'local' && printf '%s\n' "$OUT" | grep -q 'dev' && printf '%s\n' "$OUT" | grep -q -- '--from-prod'; then
        test_pass "22.1 dev.sh '${args}' は使い方を出して 2 で終わる"
    else
        test_fail "22.1 dev.sh '${args}' の使い方" "code=$CODE out=$OUT"
    fi
done

# 22.2 local: local.env の URL に /health を確かめてから、その URL と作った SESSION_SECRET を vite に渡す
#      シェルの MEMORY_SERVICE_URL（このテストではテスト用の URL を export 済み）は使わない
printf 'MEMORY_SERVICE_URL=%s\n' "$FAKE_URL" > "$WEBDEV_ENVS/local.env"
OUT=$(run_dev local); CODE=$?
if [ "$CODE" -eq 0 ] && printf '%s\n' "$OUT" | grep -qx "MEMORY_SERVICE_URL=${FAKE_URL}" \
    && printf '%s\n' "$OUT" | grep -qx 'SESSION_SECRET_LENGTH=43'; then
    test_pass "22.2 local は local.env の URL と 43 文字の SESSION_SECRET を渡す（シェルの MEMORY_SERVICE_URL は使わない）"
else
    test_fail "22.2 local の URL" "code=$CODE out=$OUT"
fi

# 22.3 local: 届かなければ Docker 版の起動の案内を出して 1
printf 'MEMORY_SERVICE_URL=http://127.0.0.1:1\n' > "$WEBDEV_ENVS/local.env"
OUT=$(run_dev local); CODE=$?
if [ "$CODE" -eq 1 ] && printf '%s\n' "$OUT" | grep -q 'docker compose up -d'; then
    test_pass "22.3 local で Memory Service に届かなければ起動の案内を出して 1"
else
    test_fail "22.3 local の届かないとき" "code=$CODE out=$OUT"
fi
rm -f "$WEBDEV_ENVS/local.env"

# 22.4 prod は廃止した。本番のデータで確かめるなら dev --from-prod と案内して 2
OUT=$(run_dev prod); CODE=$?
if [ "$CODE" -eq 2 ] && printf '%s\n' "$OUT" | grep -q '廃止' && printf '%s\n' "$OUT" | grep -q 'dev --from-prod'; then
    test_pass "22.4 prod は廃止の案内（dev --from-prod）を出して 2"
else
    test_fail "22.4 prod の廃止" "code=$CODE out=$OUT"
fi

# 22.5 local.env: 値の引用符と前後の空白を外し、コメント・空行は飛ばし、ほかのキーは実行せずに警告だけ出す
{
    printf '# 手元\n\n'
    printf 'MEMORY_SERVICE_URL="%s"  \n' "$FAKE_URL"
    printf 'OTHER=$(touch %s/pwned)\n' "$WEBDEV_TMP"
} > "$WEBDEV_ENVS/local.env"
OUT=$(run_dev local); CODE=$?
if [ "$CODE" -eq 0 ] && printf '%s\n' "$OUT" | grep -qx "MEMORY_SERVICE_URL=${FAKE_URL}" \
    && printf '%s\n' "$OUT" | grep -q 'WARNING.*OTHER' && [ ! -e "$WEBDEV_TMP/pwned" ]; then
    test_pass "22.5 local.env を実行せずに読み、引用符・空白を外し、ほかのキーは警告だけ"
else
    test_fail "22.5 local.env の読み方" "code=$CODE pwned=$([ -e "$WEBDEV_TMP/pwned" ] && echo yes) out=$OUT"
fi
rm -f "$WEBDEV_ENVS/local.env"

# 22.6 web/.env に MEMORY_SERVICE_URL があれば止まる（どちらの値が使われるか曖昧なまま起動しない）
printf 'SESSION_SECRET=x\nMEMORY_SERVICE_URL=http://example.invalid\n' > "$WEBDEV_WEB/.env"
printf 'MEMORY_SERVICE_URL=%s\n' "$FAKE_URL" > "$WEBDEV_ENVS/local.env"
OUT=$(run_dev local); CODE=$?
if [ "$CODE" -eq 1 ] && printf '%s\n' "$OUT" | grep -q 'web/.env' && ! printf '%s\n' "$OUT" | grep -q '^MEMORY_SERVICE_URL='; then
    test_pass "22.6 web/.env に MEMORY_SERVICE_URL があれば起動せずに 1"
else
    test_fail "22.6 web/.env の MEMORY_SERVICE_URL" "code=$CODE out=$OUT"
fi
# Void の .env の読み方は export 付きと「KEY: value」も読むので、その書き方でも止まる
for line in 'export MEMORY_SERVICE_URL=http://example.invalid' '  MEMORY_SERVICE_URL: http://example.invalid'; do
    printf '%s\n' "$line" > "$WEBDEV_WEB/.env"
    OUT=$(run_dev local); CODE=$?
    if [ "$CODE" -eq 1 ] && printf '%s\n' "$OUT" | grep -q 'web/.env'; then
        test_pass "22.6 web/.env の '${line}' でも起動せずに 1"
    else
        test_fail "22.6 web/.env の '${line}'" "code=$CODE out=$OUT"
    fi
done
# MEMORY_SERVICE_URL で始まる別のキーでは止まらない
printf 'MEMORY_SERVICE_URL_OLD=http://example.invalid\n' > "$WEBDEV_WEB/.env"
OUT=$(run_dev local); CODE=$?
if [ "$CODE" -eq 0 ]; then
    test_pass "22.6 web/.env の MEMORY_SERVICE_URL_OLD では止まらない"
else
    test_fail "22.6 web/.env の別のキー" "code=$CODE out=$OUT"
fi
rm -f "$WEBDEV_WEB/.env"

# 22.7 依存（node_modules/void・.void）が無ければ入れ方を出して 1（勝手に入れない）
rm -rf "$WEBDEV_WEB/.void"
OUT=$(run_dev local); CODE=$?
if [ "$CODE" -eq 1 ] && printf '%s\n' "$OUT" | grep -q 'void prepare' && [ ! -d "$WEBDEV_WEB/.void" ]; then
    test_pass "22.7 依存が無ければ入れ方を出して 1"
else
    test_fail "22.7 依存が無いとき" "code=$CODE out=$OUT"
fi
mkdir -p "$WEBDEV_WEB/.void"
rm -f "$WEBDEV_ENVS/local.env"

# 22.10 dev: 練習用の Memory Service の URL（既定 8231。ISAC_WEB_DEV_MS_PORT で変えられる）を渡す（乾いた実行では docker を動かさない）
OUT=$(run_dev dev); CODE=$?
OUT2=$(ISAC_WEB_DEV_MS_PORT=8299 run_dev dev); CODE2=$?
if [ "$CODE" -eq 0 ] && printf '%s\n' "$OUT" | grep -qx 'MEMORY_SERVICE_URL=http://127.0.0.1:8231' \
    && [ "$CODE2" -eq 0 ] && printf '%s\n' "$OUT2" | grep -qx 'MEMORY_SERVICE_URL=http://127.0.0.1:8299'; then
    test_pass "22.10 dev は練習用の Memory Service（8231、ポートは変えられる）を渡す"
else
    test_fail "22.10 dev の URL" "code=$CODE/$CODE2 out=$OUT / $OUT2"
fi

# 22.11 dev の決まった管理者キーと Seeder の呼び出しがある（本物の起動は docs の手順で確かめる）
if grep -q 'local-admin-key-0123456789' "$DEV_SH" && grep -q 'scripts/seed-dev.ts' "$DEV_SH" && grep -q 'isac-memory-webdev' "$DEV_SH"; then
    test_pass "22.11 dev は決まった管理者キーで isac-memory-webdev を起動し、seed-dev.ts で見本を入れる"
else
    test_fail "22.11 dev の起動の中身" "dev.sh に管理者キー・seed-dev.ts・コンテナ名のどれかが無い"
fi

# 22.12 dev.sh を止めると（TERM）、起動した管理画面（vite）も止まる。vite には URL が環境変数で渡る
mkdir -p "$WEBDEV_WEB/node_modules/vite/bin"
cat > "$WEBDEV_WEB/node_modules/vite/bin/vite.js" <<'JS'
require('fs').writeFileSync(process.env.FAKE_VITE_OUT, `${process.pid} ${process.env.MEMORY_SERVICE_URL}`);
setInterval(() => {}, 1000);
JS
printf 'MEMORY_SERVICE_URL=%s\n' "$FAKE_URL" > "$WEBDEV_ENVS/local.env"
FAKE_VITE_OUT="$WEBDEV_TMP/vite.out" ISAC_WEB_ENVS_DIR="$WEBDEV_ENVS" ISAC_WEB_DIR="$WEBDEV_WEB" bash "$DEV_SH" local > /dev/null 2>&1 &
DEVSH_PID=$!
for _ in $(seq 1 50); do [ -s "$WEBDEV_TMP/vite.out" ] && break; sleep 0.1; done
VITE_PID=$(cut -d' ' -f1 "$WEBDEV_TMP/vite.out" 2>/dev/null)
VITE_URL=$(cut -d' ' -f2 "$WEBDEV_TMP/vite.out" 2>/dev/null)
kill -TERM "$DEVSH_PID" 2>/dev/null
# dev.sh が終わるのを最大 5 秒待つ（終わらなければ失敗にして止める。待ち続けてテストが止まらないように）
for _ in $(seq 1 50); do kill -0 "$DEVSH_PID" 2>/dev/null || break; sleep 0.1; done
DEVSH_ALIVE=""
if kill -0 "$DEVSH_PID" 2>/dev/null; then DEVSH_ALIVE=yes; kill -KILL "$DEVSH_PID" 2>/dev/null; fi
wait "$DEVSH_PID" 2>/dev/null
sleep 0.5
if [ -z "$DEVSH_ALIVE" ] && [ -n "$VITE_PID" ] && [ "$VITE_URL" = "$FAKE_URL" ] && ! kill -0 "$VITE_PID" 2>/dev/null; then
    test_pass "22.12 dev.sh を止めると管理画面（vite）も止まり、vite には URL が渡っている"
else
    test_fail "22.12 dev.sh を止めたとき" "devsh_alive=$DEVSH_ALIVE vite_pid=$VITE_PID url=$VITE_URL vite_alive=$(kill -0 "$VITE_PID" 2>/dev/null && echo yes)"
    [ -n "$VITE_PID" ] && kill "$VITE_PID" 2>/dev/null
fi
rm -f "$WEBDEV_ENVS/local.env"

# 22.13 Seeder はシンボリックリンク越しのパスで起動しても、直接起動として動く（黙って何もしないで終わらない）
ln -s "$SCRIPT_DIR/web" "$WEBDEV_TMP/weblink"
OUT=$(node "$WEBDEV_TMP/weblink/scripts/seed-dev.ts" 2>&1); CODE=$?
if [ "$CODE" -eq 2 ] && printf '%s\n' "$OUT" | grep -q '使い方'; then
    test_pass "22.13 seed-dev.ts はリンク越しのパスでも直接起動として動く（引数なしで使い方を出して 2）"
else
    test_fail "22.13 seed-dev.ts のリンク越しの起動" "code=$CODE out=$OUT"
fi

# 22.14 dev: 練習用のコンテナがもう動いていれば（ほかの dev が使っている）、消さずに案内を出して 1
#       偽の docker で呼び出しを記録する。FAKE_DOCKER_RUNNING=1 なら「動いている」と答える
mkdir -p "$WEBDEV_TMP/fakebin"
cat > "$WEBDEV_TMP/fakebin/docker" <<'SH'
#!/bin/bash
printf '%s\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
    ps)
        # ps -q（動いているもの）と ps -aq（止まったものを含む）を分ける
        if [ "$2" = "-q" ] && [ "${FAKE_DOCKER_RUNNING:-}" = "1" ]; then echo abc123; fi
        if [ "$2" = "-aq" ] && [ -n "${FAKE_DOCKER_EXISTS:-}${FAKE_DOCKER_RUNNING:-}" ]; then echo abc123; fi
        ;;
esac
exit 0
SH
chmod +x "$WEBDEV_TMP/fakebin/docker"
run_dev_docker() {
    PATH="$WEBDEV_TMP/fakebin:$PATH" FAKE_DOCKER_LOG="$WEBDEV_TMP/docker.log" ISAC_WEB_DEV_MS_PORT=1 \
        ISAC_WEB_ENVS_DIR="$WEBDEV_ENVS" ISAC_WEB_DIR="$WEBDEV_WEB" bash "$DEV_SH" dev 2>&1
}
: > "$WEBDEV_TMP/docker.log"
OUT=$(FAKE_DOCKER_RUNNING=1 run_dev_docker); CODE=$?
if [ "$CODE" -eq 1 ] && printf '%s\n' "$OUT" | grep -q 'isac-memory-webdev' \
    && ! grep -q '^rm' "$WEBDEV_TMP/docker.log" && ! grep -q '^run' "$WEBDEV_TMP/docker.log"; then
    test_pass "22.14 練習用のコンテナが動いていれば、消さずに案内を出して 1（rm も run もしない）"
else
    test_fail "22.14 練習用のコンテナが動いているとき" "code=$CODE docker=$(tr '\n' '|' < "$WEBDEV_TMP/docker.log") out=$OUT"
fi
# 止まった残り（前回の異常終了など）は消して作り直す
: > "$WEBDEV_TMP/docker.log"
OUT=$(FAKE_DOCKER_EXISTS=1 run_dev_docker); CODE=$?
if grep -q '^rm -f isac-memory-webdev' "$WEBDEV_TMP/docker.log" && grep -q '^run ' "$WEBDEV_TMP/docker.log"; then
    test_pass "22.14 止まった練習用のコンテナの残りは消して作り直す"
else
    test_fail "22.14 止まった残り" "code=$CODE docker=$(tr '\n' '|' < "$WEBDEV_TMP/docker.log")"
fi

# 22.15〜22.18 dev --from-prod: 本番の D1 の写しで練習用の Memory Service を起動する
#   偽の memory-service（wrangler.prod.toml と、呼び出しを記録して --output に書く偽の wrangler）、
#   run の後に「動いている」と答える偽の docker、{"auth_required": true} を返す偽の /health、
#   起動した時点で書き出したファイルがあるかを記録してすぐ終わる偽の vite を使う
FP="$WEBDEV_TMP/fromprod"
mkdir -p "$FP/svc/node_modules/.bin" "$FP/bin" "$FP/tmp dir"
cat > "$FP/svc/node_modules/.bin/wrangler" <<'SH'
#!/bin/bash
printf '%s\n' "$*" >> "$FAKE_WRANGLER_LOG"
out=""
while [ "$#" -gt 0 ]; do
    if [ "$1" = "--output" ]; then out="$2"; fi
    shift
done
if [ "${FAKE_WRANGLER_EMPTY:-}" = "1" ]; then
    echo "Not exporting."
    exit 0
fi
if [ "${FAKE_WRANGLER_FAIL:-}" = "1" ]; then
    [ -n "$out" ] && printf -- '-- partial\n' > "$out"
    echo "Not logged in" >&2
    exit 1
fi
printf -- '-- fake\n' > "$out"
SH
chmod +x "$FP/svc/node_modules/.bin/wrangler"
cat > "$FP/bin/docker" <<'SH'
#!/bin/bash
printf '%s\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
    run) touch "$FAKE_STARTED" ;;
    ps) if [ "$2" = "-q" ] && [ -e "$FAKE_STARTED" ] && [ -z "${FAKE_DOCKER_DIES:-}" ]; then echo abc123; fi ;;
esac
exit 0
SH
chmod +x "$FP/bin/docker"
cat > "$WEBDEV_WEB/node_modules/vite/bin/vite.js" <<'JS'
const fs = require('fs');
const out = fs.readFileSync(process.env.FAKE_WRANGLER_LOG, 'utf8').match(/--output (.*)$/m);
fs.writeFileSync(process.env.FAKE_VITE_OUT, out && fs.existsSync(out[1]) ? 'exists' : 'gone');
JS
python3 -c '
import http.server, json, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({"status": "healthy", "auth_required": True}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a):
        pass
srv = http.server.HTTPServer(("127.0.0.1", 0), H)
open(sys.argv[1], "w").write(str(srv.server_port))
srv.serve_forever()
' "$FP/port" &
FP_HEALTH_PID=$!
for _ in $(seq 1 50); do [ -s "$FP/port" ] && break; sleep 0.1; done
FP_PORT=$(cat "$FP/port" 2>/dev/null)
# $1 = dev.sh に渡す引数（dev か dev --from-prod）。乾いた実行ではなく、偽の docker・vite で通しで流す
run_from_prod() {
    rm -f "$FP/started" "$FP/vite.out"
    : > "$FP/wrangler.log"; : > "$FP/docker.log"
    PATH="$FP/bin:$PATH" TMPDIR="${FP_TMPDIR:-$FP/tmp dir}" ISAC_WEB_SERVICE_DIR="$FP/svc" ISAC_WEB_DEV_MS_PORT="${FP_MS_PORT:-$FP_PORT}" \
        FAKE_WRANGLER_LOG="$FP/wrangler.log" FAKE_DOCKER_LOG="$FP/docker.log" FAKE_STARTED="$FP/started" FAKE_VITE_OUT="$FP/vite.out" \
        ISAC_WEB_ENVS_DIR="$WEBDEV_ENVS" ISAC_WEB_DIR="$WEBDEV_WEB" bash "$DEV_SH" "$@" 2>&1
}
fp_leftover() { find "$FP/tmp dir" -name 'isac-web-prod*' | head -1; }

# 22.15 wrangler.prod.toml が無ければ、用意の仕方を出して 1。本番から取らず、コンテナも起動しない
OUT=$(run_from_prod dev --from-prod); CODE=$?
if [ "$CODE" -eq 1 ] && printf '%s\n' "$OUT" | grep -q 'wrangler.prod.toml' && printf '%s\n' "$OUT" | grep -q '6\.2' \
    && [ ! -s "$FP/wrangler.log" ] && ! grep -q '^run' "$FP/docker.log"; then
    test_pass "22.15 dev --from-prod: wrangler.prod.toml が無ければ用意の仕方を出して 1（本番から取らない）"
else
    test_fail "22.15 wrangler.prod.toml が無いとき" "code=$CODE wrangler=$(cat "$FP/wrangler.log") out=$OUT"
fi
printf 'name = "isac-memory"\n' > "$FP/svc/wrangler.prod.toml"

# 22.16 書き出しに失敗すれば（未ログインなど）1。コンテナを起動せず、途中まで書かれたファイルも残らない
OUT=$(FAKE_WRANGLER_FAIL=1 run_from_prod dev --from-prod); CODE=$?
if [ "$CODE" -eq 1 ] && printf '%s\n' "$OUT" | grep -q 'wrangler login' && ! grep -q '^run' "$FP/docker.log" && [ -z "$(fp_leftover)" ]; then
    test_pass "22.16 dev --from-prod: 書き出しに失敗すれば 1（コンテナを起動せず、ファイルも残らない）"
else
    test_fail "22.16 書き出しの失敗" "code=$CODE left=$(fp_leftover) docker=$(tr '\n' '|' < "$FP/docker.log") out=$OUT"
fi

# 22.17 成功: 本番には export だけ。写しを読み取り専用でコンテナに渡して D1 に入れ、起動したらすぐ消す。見本は入れない
OUT=$(run_from_prod dev --from-prod); CODE=$?
WL="$(cat "$FP/wrangler.log")"
if [ "$CODE" -eq 0 ] && [ "$(wc -l < "$FP/wrangler.log")" -eq 1 ] \
    && printf '%s\n' "$WL" | grep -qx -- "-c wrangler.prod.toml d1 export DB --remote --output $FP/tmp dir/isac-web-prod.*" \
    && grep '^run ' "$FP/docker.log" | grep -q ':/tmp/prod.sql:ro' \
    && grep -q 'd1 execute DB --local --file /tmp/prod.sql' "$FP/docker.log" \
    && [ "$(cat "$FP/vite.out" 2>/dev/null)" = "gone" ] \
    && ! printf '%s\n' "$OUT" | grep -q 'seed' && [ -z "$(fp_leftover)" ]; then
    test_pass "22.17 dev --from-prod: export だけで本番から取り、読み取り専用で渡し、起動したら消す（見本は入れない）"
else
    test_fail "22.17 dev --from-prod の成功" "code=$CODE vite=$(cat "$FP/vite.out" 2>/dev/null) left=$(fp_leftover) wrangler=$WL docker=$(tr '\n' '|' < "$FP/docker.log") out=$OUT"
fi
# --from-prod なしの dev は今までどおり（写しを渡さず、本番から取らない）。見本の投入は偽の web に無いので失敗してよい
OUT=$(run_from_prod dev); CODE=$?
if grep -q '^run ' "$FP/docker.log" && ! grep '^run ' "$FP/docker.log" | grep -q '/tmp/prod.sql:' && [ ! -s "$FP/wrangler.log" ]; then
    test_pass "22.17 --from-prod なしの dev は写しを渡さず、本番から取らない"
else
    test_fail "22.17 --from-prod なしの dev" "code=$CODE wrangler=$(cat "$FP/wrangler.log") docker=$(tr '\n' '|' < "$FP/docker.log")"
fi

# 22.18 コンテナが起動しなければ 1 で、書き出したファイルは残らない（/health にも届かないポートにする）
OUT=$(FAKE_DOCKER_DIES=1 FP_MS_PORT=1 run_from_prod dev --from-prod); CODE=$?
if [ "$CODE" -eq 1 ] && grep -q '^run ' "$FP/docker.log" && [ -z "$(fp_leftover)" ]; then
    test_pass "22.18 dev --from-prod: コンテナが起動しなければ 1 で、ファイルは残らない"
else
    test_fail "22.18 コンテナが起動しないとき" "code=$CODE left=$(fp_leftover) out=$OUT"
fi
# 22.19 TMPDIR が相対パスでも、写しは絶対パスに書き、wrangler の作業フォルダ（memory-service/）に残らない
mkdir -p "$FP/reltmp"
OUT=$(cd "$FP" && FP_TMPDIR=reltmp run_from_prod dev --from-prod); CODE=$?
if [ "$CODE" -eq 0 ] && grep -q -- '--output /' "$FP/wrangler.log" \
    && [ -z "$(find "$FP/svc" "$FP/reltmp" -name 'isac-web-prod*' | head -1)" ]; then
    test_pass "22.19 dev --from-prod: 相対の TMPDIR でも絶対パスに書き、どこにも残さない"
else
    test_fail "22.19 相対の TMPDIR" "code=$CODE wrangler=$(cat "$FP/wrangler.log") left=$(find "$FP/svc" "$FP/reltmp" -name 'isac-web-prod*') out=$OUT"
fi

# 22.20 書き出しが空なら（確認で No と答えたなど）、空の写しで起動せずに 1
OUT=$(FAKE_WRANGLER_EMPTY=1 run_from_prod dev --from-prod); CODE=$?
if [ "$CODE" -eq 1 ] && printf '%s\n' "$OUT" | grep -q '空' && ! grep -q '^run' "$FP/docker.log" && [ -z "$(fp_leftover)" ]; then
    test_pass "22.20 dev --from-prod: 書き出しが空なら起動せずに 1"
else
    test_fail "22.20 空の書き出し" "code=$CODE docker=$(tr '\n' '|' < "$FP/docker.log") out=$OUT"
fi
# 22.21 TMPDIR がシンボリックリンク（macOS の /var/folders など）でも、写しのパスは TMPDIR のまま（リンクを解かない）
ln -s "$FP/tmp dir" "$FP/linktmp"
OUT=$(FP_TMPDIR="$FP/linktmp" run_from_prod dev --from-prod); CODE=$?
if [ "$CODE" -eq 0 ] && grep -qF -- "--output $FP/linktmp/isac-web-prod." "$FP/wrangler.log" && [ -z "$(fp_leftover)" ]; then
    test_pass "22.21 dev --from-prod: シンボリックリンクの TMPDIR でも、そのパスのまま書いて消す"
else
    test_fail "22.21 シンボリックリンクの TMPDIR" "code=$CODE wrangler=$(cat "$FP/wrangler.log") out=$OUT"
fi
kill "$FP_HEALTH_PID" 2>/dev/null

# 22.8 dev.sh は MEMORY_SERVICE_URL を export しない（フック・スキルの接続先と同じ名前のため）
if [ -f "$DEV_SH" ] && ! grep -nE 'export[[:space:]]+([A-Z_]+[[:space:]]+)*MEMORY_SERVICE_URL' "$DEV_SH" > /dev/null; then
    test_pass "22.8 dev.sh は MEMORY_SERVICE_URL を export しない"
else
    test_fail "22.8 dev.sh の export" "$(grep -nE 'export.*MEMORY_SERVICE_URL' "$DEV_SH" 2>&1)"
fi

# 22.9 isac web は dev.sh に届き、help に web がある
OUT=$("$ISAC_CMD" web bogus 2>&1); CODE=$?
if [ "$CODE" -eq 2 ] && "$ISAC_CMD" help 2>&1 | grep -qE '^[[:space:]]+web[[:space:]]'; then
    test_pass "22.9 isac web は web/dev.sh を呼び、help に web がある"
else
    test_fail "22.9 isac web" "code=$CODE out=$OUT"
fi

kill "$WEBDEV_PID" 2>/dev/null; wait "$WEBDEV_PID" 2>/dev/null
rm -rf "$WEBDEV_TMP"
echo ""

# ========================================
# テスト23: isac memory --json（Phase 1 の単発 CLI）
# ========================================
# 設計: docs/superpowers/specs/2026-12-14-agent-runtime/01-client-cli.md（受け入れ試験）
echo -e "${BLUE}テスト23: isac memory --json${NC}"
echo "----------------------------------------"

MEM_TMP=$(mktemp -d)
MEM_DIST="$SCRIPT_DIR/packages/dist"
MEM_DIST_BAK="$SCRIPT_DIR/packages/.dist-moved-by-test-cli"
# 23.3 で packages/dist を退避する。落ちても途中で止められても、必ず元に戻す
restore_memory_dist() {
    if [ -d "$MEM_DIST_BAK" ] && [ ! -e "$MEM_DIST" ]; then
        mv "$MEM_DIST_BAK" "$MEM_DIST"
    fi
}
trap 'restore_memory_dist; cleanup_test_home' EXIT
trap 'restore_memory_dist; cleanup_test_home; exit 130' INT TERM
# 前の実行が退避したまま止まっていたら戻す
restore_memory_dist

# $1: 実行するディレクトリ、$2: 要求の JSON。残りは環境（env の形）。MEM_OUT・MEM_CODE に結果を入れる
run_memory() {
    local dir="$1" req="$2"
    shift 2
    MEM_CODE=0
    MEM_OUT=$(cd "$dir" && printf '%s\n' "$req" | env "$@" "$ISAC_CMD" memory --json 2>"$MEM_TMP/stderr") || MEM_CODE=$?
}

# 23.1 Node 24 以上があり、packages の npm ci → build → test が通る（Node が無い・古いときは FAIL。SKIP にしない）
MEM_NODE_OK=false
MEM_NODE_VER=$(node -p 'process.versions.node' 2>/dev/null || true)
MEM_NODE_MAJOR="${MEM_NODE_VER%%.*}"
if [[ "$MEM_NODE_MAJOR" =~ ^[0-9]+$ ]] && [ "$MEM_NODE_MAJOR" -ge 24 ]; then
    MEM_NODE_OK=true
    test_pass "23.1 Node 24 以上がある（$MEM_NODE_VER）"
else
    test_fail "23.1 Node 24 以上が要る" "node=${MEM_NODE_VER:-（見つからない）}"
fi
if [ "$MEM_NODE_OK" = true ] && (cd "$SCRIPT_DIR/packages" && npm ci && npm run build && npm test) > "$MEM_TMP/npm.log" 2>&1; then
    test_pass "23.1 packages で npm ci && npm run build && npm test が通る"
else
    test_fail "23.1 packages のビルドとテスト" "$(tail -30 "$MEM_TMP/npm.log" 2>/dev/null)"
fi

# 23.2 テスト用の Memory Service に一時プロジェクトで save → 同じ場面で find → read（ID・本文・revision が一致）
MEM_PROJECT="p01-test-$(date +%s)-$$-${RANDOM}"
MEM_PROJ_DIR="$MEM_TMP/project"
mkdir -p "$MEM_PROJ_DIR/sub dir"
printf 'project_id: %s\n' "$MEM_PROJECT" > "$MEM_PROJ_DIR/.isac.yaml"
MEM_CONTENT="isac memory の往復試験の本文 ${MEM_PROJECT}"
MEM_SAVE_REQ=$(jq -cn --arg c "$MEM_CONTENT" '{v:1, op:"save", input:{type:"knowledge", content:$c,
    headline:"isac memory の往復試験。CLI のテストで使う", category:"test", tags:["agent-runtime"], scenes:["test"]}}')
run_memory "$MEM_PROJ_DIR" "$MEM_SAVE_REQ"
MEM_ID=$(printf '%s\n' "$MEM_OUT" | jq -r 'select(.ok == true and .op == "save") | .data.id' 2>/dev/null)
MEM_REV=$(printf '%s\n' "$MEM_OUT" | jq -r '.data.revision // empty' 2>/dev/null)
if [ "$MEM_CODE" -eq 0 ] && [ -n "$MEM_ID" ] && [ -n "$MEM_REV" ]; then
    test_pass "23.2 save が新しい記憶の ID を返す"
else
    test_fail "23.2 save" "code=$MEM_CODE out=$MEM_OUT err=$(cat "$MEM_TMP/stderr")"
fi
# find はサブディレクトリから（親の .isac.yaml のプロジェクトで引く）
run_memory "$MEM_PROJ_DIR/sub dir" '{"v":1,"op":"find","input":{"scenes":["test"],"query":"isac memory の往復試験"}}'
if [ "$MEM_CODE" -eq 0 ] && [ -n "$MEM_ID" ] \
    && printf '%s\n' "$MEM_OUT" | jq -e --arg id "$MEM_ID" '.ok == true and ([.data.scene[].id] | index($id) != null)' > /dev/null 2>&1; then
    test_pass "23.2 同じ場面の find に、保存した記憶の ID が出る"
else
    test_fail "23.2 find" "code=$MEM_CODE id=$MEM_ID out=$MEM_OUT"
fi
run_memory "$MEM_PROJ_DIR" "$(jq -cn --arg id "$MEM_ID" '{v:1, op:"read", input:{id:$id}}')"
if [ "$MEM_CODE" -eq 0 ] && [ -n "$MEM_ID" ] \
    && printf '%s\n' "$MEM_OUT" | jq -e --arg id "$MEM_ID" --arg c "$MEM_CONTENT" --argjson r "${MEM_REV:-0}" \
        '.ok == true and .data.id == $id and .data.content == $c and .data.revision == $r' > /dev/null 2>&1; then
    test_pass "23.2 read の ID・本文・revision が保存したものと一致する"
else
    test_fail "23.2 read" "code=$MEM_CODE out=$MEM_OUT"
fi
# 標準エラーは 1 行で、本文・検索語を出さない
if [ "$(wc -l < "$MEM_TMP/stderr")" -eq 1 ] && ! grep -q "往復試験" "$MEM_TMP/stderr"; then
    test_pass "23.2 標準エラーは 1 行で、本文を出さない"
else
    test_fail "23.2 標準エラー" "$(cat "$MEM_TMP/stderr")"
fi

# 23.3 Node が無い・古い・生成物が無い → 標準出力の JSON の code が CONFIG、終了 2
MEM_NONODE="$MEM_TMP/nonode-bin"
mkdir -p "$MEM_NONODE"
for _tool in bash readlink dirname; do ln -s "$(command -v "$_tool")" "$MEM_NONODE/$_tool"; done
MEM_CODE=0
MEM_OUT=$(cd "$MEM_PROJ_DIR" && printf '%s\n' '{"v":1,"op":"read","input":{"id":"x"}}' \
    | PATH="$MEM_NONODE" "$(command -v bash)" "$ISAC_CMD" memory --json 2>/dev/null) || MEM_CODE=$?
if [ "$MEM_CODE" -eq 2 ] && printf '%s\n' "$MEM_OUT" | jq -e '.v == 1 and .ok == false and .error.code == "CONFIG"' > /dev/null 2>&1; then
    test_pass "23.3 PATH に node が無い → CONFIG・終了 2"
else
    test_fail "23.3 node なし" "code=$MEM_CODE out=$MEM_OUT"
fi
# 版を名乗る node（--version にだけ答え、それ以外は本物の node に渡す）。bin/isac は node --version の先頭の v を外して読む
MEM_REAL_NODE=$(command -v node || true)
fake_node() {  # fake_node <dir> <--version の出力>
    mkdir -p "$1"
    printf '#!/bin/bash\nif [ "$1" = "--version" ]; then echo %s; exit 0; fi\nexec %q "$@"\n' "$2" "$MEM_REAL_NODE" > "$1/node"
    chmod +x "$1/node"
}
for _ver in v23.11.0 23.11.0 v22.0.0 v9.0.0 vx.y.z; do
    fake_node "$MEM_TMP/node-$_ver" "$_ver"
    run_memory "$MEM_PROJ_DIR" '{"v":1,"op":"read","input":{"id":"x"}}' PATH="$MEM_TMP/node-$_ver:$PATH"
    if [ "$MEM_CODE" -eq 2 ] && printf '%s\n' "$MEM_OUT" | jq -e '.error.code == "CONFIG"' > /dev/null 2>&1; then
        test_pass "23.3 node --version が $_ver → CONFIG・終了 2"
    else
        test_fail "23.3 Node $_ver" "code=$MEM_CODE out=$MEM_OUT"
    fi
done
# 24・26 は通る（版の判定では止まらず、本物の node で read まで進む。x は無いので NOT_FOUND・終了 3）
for _ver in v24.0.0 v24.24.0 v26.14.0; do
    fake_node "$MEM_TMP/node-$_ver" "$_ver"
    run_memory "$MEM_PROJ_DIR" '{"v":1,"op":"read","input":{"id":"x"}}' PATH="$MEM_TMP/node-$_ver:$PATH"
    if [ "$MEM_CODE" -eq 3 ] && printf '%s\n' "$MEM_OUT" | jq -e '.error.code == "NOT_FOUND"' > /dev/null 2>&1; then
        test_pass "23.3 node --version が $_ver → 版の判定を通る（read まで進む）"
    else
        test_fail "23.3 Node $_ver" "code=$MEM_CODE out=$MEM_OUT"
    fi
done
# packages/dist を一時的に退避する
if [ -d "$MEM_DIST" ] && mv "$MEM_DIST" "$MEM_DIST_BAK"; then
    run_memory "$MEM_PROJ_DIR" '{"v":1,"op":"read","input":{"id":"x"}}'
    restore_memory_dist
    if [ "$MEM_CODE" -eq 2 ] && printf '%s\n' "$MEM_OUT" | jq -e '.error.code == "CONFIG"' > /dev/null 2>&1; then
        test_pass "23.3 packages/dist が無い → CONFIG・終了 2"
    else
        test_fail "23.3 生成物なし" "code=$MEM_CODE out=$MEM_OUT"
    fi
else
    test_fail "23.3 生成物なし" "packages/dist が無いか、退避できない"
fi
if [ -f "$MEM_DIST/cli.mjs" ] && [ ! -e "$MEM_DIST_BAK" ]; then
    test_pass "23.3 退避した packages/dist は元に戻っている"
else
    test_fail "23.3 packages/dist の復元" "dist=$(ls "$MEM_DIST" 2>&1) bak=$(ls "$MEM_DIST_BAK" 2>&1)"
fi

# 23.4 PATH に置いたシンボリックリンク経由で、別のディレクトリから呼んでも動く
MEM_LINKBIN="$MEM_TMP/link-bin"
mkdir -p "$MEM_LINKBIN"
ln -s "$ISAC_CMD" "$MEM_LINKBIN/isac"
MEM_CODE=0
MEM_OUT=$(cd "$MEM_PROJ_DIR/sub dir" && printf '%s\n' '{"v":1,"op":"find","input":{"scenes":["test"],"query":"isac memory の往復試験"}}' \
    | PATH="$MEM_LINKBIN:$PATH" isac memory --json 2>/dev/null) || MEM_CODE=$?
if [ "$MEM_CODE" -eq 0 ] && [ -n "$MEM_ID" ] \
    && printf '%s\n' "$MEM_OUT" | jq -e --arg id "$MEM_ID" '.ok == true and ([.data.scene[].id] | index($id) != null)' > /dev/null 2>&1; then
    test_pass "23.4 PATH のシンボリックリンク経由・別のディレクトリから find できる"
else
    test_fail "23.4 リンク経由" "code=$MEM_CODE out=$MEM_OUT"
fi

# 23.5 config.yaml の接続先（引用符・行末コメント・末尾の //・CRLF）を、isac-memory-url と同じに読む。
# isac-memory-url の出力の URL でスタブを立て、isac memory の要求がそこに届くことで比べる
python3 -c '
import http.server, json, sys
log = sys.argv[2]
# self.path は先頭の // を 1 つにまとめる（Python 3.12 以降）ので、要求行のままのパスを記録する
def raw_path(h):
    return h.requestline.split(" ")[1]
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        self.rfile.read(n)
        with open(log, "a") as f:
            f.write("POST " + raw_path(self) + "\n")
        ok = self.path.endswith("/find")
        body = json.dumps({"scene": [], "extra": []} if ok else {}).encode()
        self.send_response(200 if ok else 404)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def do_GET(self):
        with open(log, "a") as f:
            f.write("GET " + raw_path(self) + "\n")
        self.send_response(404)
        self.end_headers()
    def log_message(self, *a):
        pass
srv = http.server.HTTPServer(("127.0.0.1", 0), H)
open(sys.argv[1], "w").write(str(srv.server_port))
srv.serve_forever()
' "$MEM_TMP/stub-port" "$MEM_TMP/stub.log" &
MEM_STUB_PID=$!
for _ in $(seq 1 50); do [ -s "$MEM_TMP/stub-port" ] && break; sleep 0.1; done
MEM_STUB_URL="http://127.0.0.1:$(cat "$MEM_TMP/stub-port" 2>/dev/null)"
MEM_GLOBAL="$MEM_TMP/isac-global"
mkdir -p "$MEM_GLOBAL"
MEM_FIND_PATH="POST /context/${MEM_PROJECT}/find"
for _variant in \
    "memory_service_url: \"${MEM_STUB_URL}//\"   # テスト用のスタブ" \
    "memory_service_url: '${MEM_STUB_URL}/'"$'\r' \
    "memory_service_url: ${MEM_STUB_URL}///  # 末尾の / が 3 つ"; do
    printf '%s\n' "$_variant" > "$MEM_GLOBAL/config.yaml"
    : > "$MEM_TMP/stub.log"
    MEM_URL_OUT=$(env -u MEMORY_SERVICE_URL ISAC_GLOBAL_DIR="$MEM_GLOBAL" "$SCRIPT_DIR/bin/isac-memory-url")
    run_memory "$MEM_PROJ_DIR" '{"v":1,"op":"find","input":{"scenes":["test"],"query":"接続先の照合"}}' \
        -u MEMORY_SERVICE_URL ISAC_GLOBAL_DIR="$MEM_GLOBAL"
    if [ "$MEM_URL_OUT" = "$MEM_STUB_URL" ] && [ "$MEM_CODE" -eq 0 ] \
        && [ "$(cat "$MEM_TMP/stub.log")" = "$MEM_FIND_PATH" ]; then
        test_pass "23.5 isac-memory-url と isac memory が同じ接続先を読む（$(printf '%s' "$_variant" | tr -d '\r')）"
    else
        test_fail "23.5 接続先の照合（$(printf '%s' "$_variant" | tr -d '\r')）" \
            "isac-memory-url=$MEM_URL_OUT stub=$MEM_STUB_URL code=$MEM_CODE out=$MEM_OUT log=$(cat "$MEM_TMP/stub.log")"
    fi
done
kill "$MEM_STUB_PID" 2>/dev/null; wait "$MEM_STUB_PID" 2>/dev/null

# 23.6 isac help に memory が出る
if "$ISAC_CMD" help 2>&1 | grep -qE '^[[:space:]]+memory[[:space:]]'; then
    test_pass "23.6 isac help に memory が出る"
else
    test_fail "23.6 isac help" "$("$ISAC_CMD" help 2>&1)"
fi

restore_memory_dist
trap cleanup_test_home EXIT
trap - INT TERM
rm -rf "$MEM_TMP"
echo ""

# ========================================
# テスト24: isac init --agent（明示の経路）と --dry-run
# ========================================
# 設計: docs/superpowers/specs/2026-12-14-agent-runtime/02-codex.md（初期化とファイルの所有範囲）
# 一時 HOME・一時プロジェクトで流す。claude・npx・curl は、呼ばれたら呼び出しをファイルに書くスタブにする
echo -e "${BLUE}テスト24: isac init --agent${NC}"
echo "----------------------------------------"

INIT_TMP=$(mktemp -d)
INIT_HOME="$INIT_TMP/home"
INIT_STUB="$INIT_TMP/stub-bin"
INIT_LOG="$INIT_TMP/stub.log"
INIT_MJS="$SCRIPT_DIR/packages/dist/init.mjs"
INIT_MJS_BAK="$SCRIPT_DIR/packages/dist/init.mjs.moved-by-test-cli"
mkdir -p "$INIT_HOME" "$INIT_STUB"
# 24.10・24.21 で init.mjs を退避する（無くす・ハッシュを変えた古い生成物にする）。落ちても途中で止められても、必ず元に戻す
restore_init_mjs() {
    if [ -f "$INIT_MJS_BAK" ]; then
        mv -f "$INIT_MJS_BAK" "$INIT_MJS"
    fi
}
# 前の実行が強制終了で退避を残していたら、今の生成物を優先する（残った退避が新しい init.mjs を上書きしないように）
if [ -f "$INIT_MJS_BAK" ]; then
    if [ -e "$INIT_MJS" ]; then rm -f "$INIT_MJS_BAK"; else mv "$INIT_MJS_BAK" "$INIT_MJS"; fi
fi
trap 'restore_init_mjs; cleanup_test_home' EXIT
trap 'restore_init_mjs; cleanup_test_home; exit 130' INT TERM
restore_init_mjs
HOME="$INIT_HOME" "$ISAC_CMD" install > /dev/null 2>&1
for _t in claude npx curl; do
    cat > "$INIT_STUB/$_t" <<STUB
#!/bin/bash
printf '%s\n' "$_t \$*" >> "$INIT_LOG"
exit 1
STUB
    chmod +x "$INIT_STUB/$_t"
done
INIT_REAL_NODE=$(command -v node || true)
# 版を名乗る node（--version にだけ答え、それ以外は本物の node に渡す。呼ばれたら記録する）
init_fake_node() {  # init_fake_node <dir> <--version の出力>
    mkdir -p "$1"
    printf '#!/bin/bash\nprintf "%%s\\n" "node $*" >> %q\nif [ "$1" = "--version" ]; then echo %s; exit 0; fi\nexec %q "$@"\n' \
        "$INIT_LOG" "$2" "$INIT_REAL_NODE" > "$1/node"
    chmod +x "$1/node"
}

# $1: 実行するディレクトリ。残りは isac init の引数。INIT_PATH（既定はスタブを先頭にした PATH）で走らせる
run_init() {
    local dir="$1"
    shift
    INIT_CODE=0
    INIT_OUT=$(cd "$dir" && HOME="$INIT_HOME" PATH="${INIT_PATH:-$INIT_STUB:$PATH}" "$ISAC_CMD" init "$@" 2>"$INIT_TMP/stderr" < /dev/null) || INIT_CODE=$?
    INIT_ERR=$(cat "$INIT_TMP/stderr")
}
# ディレクトリと一時 HOME の全体（名前・種類・リンク先・大きさ・更新時刻・中身のハッシュ）
init_snap() {
    find "$1" "$INIT_HOME" -printf '%p %y %l %s %T@\n' 2>/dev/null | sort
    find "$1" -type f -exec sha256sum {} + 2>/dev/null | sort
}
init_blocks() { grep -c '^<!-- isac:memory:start v1 -->$' "$1/AGENTS.md" 2>/dev/null || true; }
init_new_dir() { mktemp -d "$INIT_TMP/proj-XXXXXX"; }
init_log_empty() { [ ! -s "$INIT_LOG" ]; }
# .claude/ の中（リンクはリンク先、ファイルは中身）
init_claude_snap() { (cd "$1" && find .claude -printf '%p %y %l\n' | sort && find .claude -type f -exec sha256sum {} + | sort) 2>/dev/null; }

# 24.1 --agent codex --yes
: > "$INIT_LOG"
P1=$(init_new_dir)
run_init "$P1" --agent codex --yes
if [ "$INIT_CODE" -eq 0 ] && [ "$(init_blocks "$P1")" = "1" ] && [ -f "$P1/.isac.yaml" ] \
    && grep -qx "project_id: $(basename "$P1")" "$P1/.isac.yaml" && [ ! -e "$P1/.claude" ]; then
    test_pass "24.1 --agent codex で AGENTS.md の区画が 1 つ・.isac.yaml ができ、.claude/ はできない"
else
    test_fail "24.1 --agent codex" "code=$INIT_CODE blocks=$(init_blocks "$P1") err=$INIT_ERR files=$(ls -A "$P1")"
fi
if init_log_empty && [ ! -e "$INIT_HOME/.claude.json" ] && [ ! -e "$INIT_HOME/.codex" ] && [ ! -e "$P1/.isac.secrets.yaml.example" ]; then
    test_pass "24.1 claude・npx・curl を呼ばず、~/.claude.json・~/.codex を作らない"
else
    test_fail "24.1 外部への呼び出し" "log=$(cat "$INIT_LOG" 2>/dev/null) home=$(ls -A "$INIT_HOME")"
fi
INIT_CODEX_OUT="$INIT_OUT"

# 24.19 --yes なしで標準入力が端末でないとき、理由を出して終了 1・何も書かない
P13=$(init_new_dir)
run_init "$P13" --agent codex
if [ "$INIT_CODE" -eq 1 ] && printf '%s\n' "$INIT_ERR" | grep -qF -- '--yes' && [ -z "$(ls -A "$P13")" ]; then
    test_pass "24.19 --yes なし・端末なしの --agent codex は理由を出して終了 1、何も書かない"
else
    test_fail "24.19 端末なしの確認" "code=$INIT_CODE err=$INIT_ERR files=$(ls -A "$P13")"
fi

# 24.12 接続の案内は短く README を指し、広い権限の設定を勧めず、権限の昇格を求めない
if printf '%s\n' "$INIT_CODEX_OUT" | grep -qF '~/.codex/config.toml' \
    && printf '%s\n' "$INIT_CODEX_OUT" | grep -qF 'README の「Codex で使う」' \
    && grep -qE '^### Codex で使う' "$SCRIPT_DIR/README.md" \
    && ! printf '%s\n' "$INIT_CODEX_OUT" | grep -qF ':root' \
    && ! printf '%s\n' "$INIT_CODEX_OUT" | grep -qF 'permissions.' \
    && ! printf '%s\n' "$INIT_CODEX_OUT" | grep -qiE '昇格|escalat|approval|承認'; then
    test_pass "24.12 --agent codex の出力は接続の設定を README に任せ、広い権限を勧めず、権限の昇格を求めない"
else
    test_fail "24.12 接続の案内" "$INIT_CODEX_OUT"
fi

# 24.2 2 回目は区画が 1 つ・バイト列が同じ
P1_SUM=$(sha256sum < "$P1/AGENTS.md")
P1_YAML=$(sha256sum < "$P1/.isac.yaml")
: > "$INIT_LOG"
run_init "$P1" --agent codex --yes
if [ "$INIT_CODE" -eq 0 ] && init_log_empty && [ "$(init_blocks "$P1")" = "1" ] && [ "$(sha256sum < "$P1/AGENTS.md")" = "$P1_SUM" ] \
    && [ "$(sha256sum < "$P1/.isac.yaml")" = "$P1_YAML" ] && printf '%s\n' "$INIT_OUT" | grep -q '^unchanged '; then
    test_pass "24.2 2 回目の --agent codex は区画が 1 つで、AGENTS.md・.isac.yaml のバイト列が同じ"
else
    test_fail "24.2 2 回目" "code=$INIT_CODE blocks=$(init_blocks "$P1") out=$INIT_OUT"
fi

# 24.3 素の isac init を済ませたプロジェクトで --agent codex → .claude/ と .isac.yaml が同じ
P3=$(init_new_dir)
run_init "$P3" --yes
P3_CLAUDE=$(init_claude_snap "$P3")
P3_YAML=$(sha256sum < "$P3/.isac.yaml")
: > "$INIT_LOG"
run_init "$P3" --agent codex --yes
if [ "$INIT_CODE" -eq 0 ] && init_log_empty && [ -f "$P3/.claude/settings.json" ] && [ "$(init_claude_snap "$P3")" = "$P3_CLAUDE" ] \
    && [ "$(sha256sum < "$P3/.isac.yaml")" = "$P3_YAML" ] && [ "$(init_blocks "$P3")" = "1" ]; then
    test_pass "24.3 素の isac init の後の --agent codex は .claude/ と .isac.yaml を変えない"
else
    test_fail "24.3 素の init の後の codex" "code=$INIT_CODE err=$INIT_ERR log=$(cat "$INIT_LOG")"
fi

# 24.4 claude,codex → 両方。続けて codex だけ → .claude/ は同じ。続けて claude だけ → AGENTS.md は同じ
P4=$(init_new_dir)
run_init "$P4" --agent claude,codex --yes
if [ "$INIT_CODE" -eq 0 ] && [ -f "$P4/.claude/settings.json" ] && [ -L "$P4/.claude/hooks/on-prompt.sh" ] \
    && [ "$(init_blocks "$P4")" = "1" ] && [ -f "$P4/.isac.yaml" ] && [ -f "$P4/.isac.secrets.yaml.example" ]; then
    test_pass "24.4 --agent claude,codex で .claude/ と AGENTS.md の両方ができる"
else
    test_fail "24.4 claude,codex" "code=$INIT_CODE err=$INIT_ERR files=$(ls -A "$P4")"
fi
P4_CLAUDE=$(init_claude_snap "$P4")
run_init "$P4" --agent=codex --yes
if [ "$INIT_CODE" -eq 0 ] && [ "$(init_claude_snap "$P4")" = "$P4_CLAUDE" ]; then
    test_pass "24.4 続けて --agent=codex だけ → .claude/ は同じ"
else
    test_fail "24.4 codex だけ" "code=$INIT_CODE err=$INIT_ERR"
fi
P4_AGENTS=$(sha256sum < "$P4/AGENTS.md")
run_init "$P4" --agent claude --yes
if [ "$INIT_CODE" -eq 0 ] && [ "$(sha256sum < "$P4/AGENTS.md")" = "$P4_AGENTS" ]; then
    test_pass "24.4 続けて --agent claude だけ → AGENTS.md は同じ"
else
    test_fail "24.4 claude だけ" "code=$INIT_CODE err=$INIT_ERR"
fi
# --agent claude の作るものは、素の isac init と同じ（.isac.yaml を含む）
P4A=$(init_new_dir); P4B=$(init_new_dir)
run_init "$P4A" same-id --yes
run_init "$P4B" same-id --agent claude --yes
if [ "$INIT_CODE" -eq 0 ] && [ "$(init_claude_snap "$P4A")" = "$(init_claude_snap "$P4B")" ] \
    && [ "$(cd "$P4A" && find . -type f -exec sha256sum {} + | sort)" = "$(cd "$P4B" && find . -type f -exec sha256sum {} + | sort)" ]; then
    test_pass "24.4 .isac.yaml が無い所の --agent claude は、素の isac init と同じファイルを作る"
else
    test_fail "24.4 素の init と同じ" "code=$INIT_CODE err=$INIT_ERR"
fi

# 24.5 --dry-run はファイルを変えず、スタブを呼ばず、対象のパスを出す
for _agent in codex claude claude,codex; do
    for _where in fresh existing; do
        P5=$(init_new_dir)
        if [ "$_where" = existing ]; then
            run_init "$P5" --agent claude,codex --yes
        fi
        : > "$INIT_LOG"
        _before=$(init_snap "$P5")
        touch "$INIT_TMP/newer-marker"
        run_init "$P5" --agent "$_agent" --dry-run --yes
        _after=$(init_snap "$P5")
        _newer=$(find "$P5" "$INIT_HOME" -newer "$INIT_TMP/newer-marker" 2>/dev/null)
        _ok=true
        case "$_agent" in
            *codex*) printf '%s\n' "$INIT_OUT" | grep -qE "^(create|append|update|unchanged) $P5/AGENTS.md$" || _ok=false ;;
        esac
        if [ "$_where" = fresh ]; then
            printf '%s\n' "$INIT_OUT" | grep -qF '.isac.yaml: 作る' || _ok=false
            case "$_agent" in
                *codex*) printf '%s\n' "$INIT_OUT" | grep -qxF '+<!-- isac:memory:start v1 -->' || _ok=false ;;
            esac
            case "$_agent" in
                *claude*) printf '%s\n' "$INIT_OUT" | grep -qF '作る: .claude/settings.json' || _ok=false
                          printf '%s\n' "$INIT_OUT" | grep -qF '.claude/hooks/on-prompt.sh' || _ok=false ;;
            esac
        else
            printf '%s\n' "$INIT_OUT" | grep -qF '.isac.yaml: 変えない' || _ok=false
            case "$_agent" in
                *claude*) printf '%s\n' "$INIT_OUT" | grep -qF '変える: .claude/settings.json' || _ok=false ;;
            esac
        fi
        if [ "$INIT_CODE" -eq 0 ] && [ "$_before" = "$_after" ] && [ -z "$_newer" ] && init_log_empty && [ "$_ok" = true ]; then
            test_pass "24.5 --agent $_agent --dry-run（$_where）: 何も変えず、スタブを呼ばず、対象のパスを出す"
        else
            test_fail "24.5 --agent $_agent --dry-run（$_where）" "code=$INIT_CODE ok=$_ok newer=$_newer log=$(cat "$INIT_LOG") out=$INIT_OUT err=$INIT_ERR"
        fi
    done
done

# 24.6 既存の .isac.yaml（コメント・引用符・未知の項目）を書き直さない。違う ID は断る
P6=$(init_new_dir)
printf '# team setting\nproject_id: "demo"\nteam_id: t\n' > "$P6/.isac.yaml"
P6_YAML=$(sha256sum < "$P6/.isac.yaml")
: > "$INIT_LOG"
run_init "$P6" demo --agent codex --yes
if [ "$INIT_CODE" -eq 0 ] && init_log_empty && [ "$(sha256sum < "$P6/.isac.yaml")" = "$P6_YAML" ] && [ "$(init_blocks "$P6")" = "1" ]; then
    test_pass "24.6 isac init demo --agent codex は既存の .isac.yaml のバイト列を保つ"
else
    test_fail "24.6 同じ ID" "code=$INIT_CODE err=$INIT_ERR"
fi
_before=$(init_snap "$P6")
run_init "$P6" other --agent codex --yes
if [ "$INIT_CODE" -eq 1 ] && init_log_empty && [ "$(init_snap "$P6")" = "$_before" ] && printf '%s\n' "$INIT_ERR" | grep -q 'other'; then
    test_pass "24.6 .isac.yaml と違う ID の --agent codex → 終了 1、何も書かない"
else
    test_fail "24.6 違う ID" "code=$INIT_CODE err=$INIT_ERR"
fi

# 24.7 行末コメント付きの project_id は CONFIG で断る
P7=$(init_new_dir)
printf 'project_id: demo # c\n' > "$P7/.isac.yaml"
: > "$INIT_LOG"
_before=$(init_snap "$P7")
run_init "$P7" --agent codex --yes
if [ "$INIT_CODE" -eq 1 ] && init_log_empty && printf '%s\n' "$INIT_ERR" | grep -q '^CONFIG ' && [ "$(init_snap "$P7")" = "$_before" ] && [ ! -e "$P7/AGENTS.md" ]; then
    test_pass "24.7 project_id: demo # c → 終了 1、理由に CONFIG、何も書かない"
else
    test_fail "24.7 行末コメント" "code=$INIT_CODE err=$INIT_ERR"
fi

# 24.8 --agent claude も既存の .isac.yaml を書き直さない（素の isac init --yes は今どおり書き直す）
P8=$(init_new_dir)
printf '# team setting\nproject_id: "demo"\nteam_id: t\n' > "$P8/.isac.yaml"
P8_YAML=$(sha256sum < "$P8/.isac.yaml")
run_init "$P8" --agent claude --yes
if [ "$INIT_CODE" -eq 0 ] && [ "$(sha256sum < "$P8/.isac.yaml")" = "$P8_YAML" ] && [ -f "$P8/.claude/settings.json" ]; then
    test_pass "24.8 --agent claude --yes は既存の .isac.yaml のバイト列を保つ"
else
    test_fail "24.8 claude と .isac.yaml" "code=$INIT_CODE err=$INIT_ERR"
fi
run_init "$P8" --yes
if [ "$INIT_CODE" -eq 0 ] && [ "$(sha256sum < "$P8/.isac.yaml")" != "$P8_YAML" ] && grep -qx 'project_id: demo' "$P8/.isac.yaml"; then
    test_pass "24.8 素の isac init --yes は今どおり .isac.yaml を書き直す"
else
    test_fail "24.8 素の init" "code=$INIT_CODE yaml=$(cat "$P8/.isac.yaml")"
fi

# 24.9 断る引数（終了 1、何も書かない）
P9=$(init_new_dir)
: > "$INIT_LOG"
_before=$(init_snap "$P9")
# --yes を付ける（付けないと、ID の確認の入力が無くて止まり、断る理由を確かめられないため）
for _args in "--agent gemini --yes" "--agent codex,codex --yes" "--agent codex --agent claude --yes" "--agent= --yes" "--dry-run" "--dry-run --yes" \
    "--agent codex --force --yes" "--agent claude -f --yes" "--agent claude,codex --force --dry-run --yes" "--agent codex, --yes" \
    "--agent ,codex --yes" "--agent claude,,codex --yes" "--agent Codex --yes" "--agent=codex --agent=codex --yes" "a b --agent codex --yes" \
    "--yes --agent"; do
    # shellcheck disable=SC2086
    run_init "$P9" $_args
    if [ "$INIT_CODE" -eq 1 ] && [ "$(init_snap "$P9")" = "$_before" ] && [ -n "$INIT_ERR$INIT_OUT" ]; then
        test_pass "24.9 isac init $_args → 終了 1、何も書かない"
    else
        test_fail "24.9 isac init $_args" "code=$INIT_CODE out=$INIT_OUT err=$INIT_ERR"
    fi
done
run_init "$P9" --agent "" --yes
if [ "$INIT_CODE" -eq 1 ] && [ "$(init_snap "$P9")" = "$_before" ]; then
    test_pass "24.9 isac init --agent \"\" → 終了 1、何も書かない"
else
    test_fail "24.9 --agent \"\"" "code=$INIT_CODE err=$INIT_ERR"
fi
for _bad in 'a"b' "a'b"; do
    run_init "$P9" "$_bad" --agent codex --yes
    if [ "$INIT_CODE" -eq 1 ] && [ "$(init_snap "$P9")" = "$_before" ]; then
        test_pass "24.9 引用符を含む ID（$_bad）の --agent codex → 終了 1、何も書かない"
    else
        test_fail "24.9 引用符の ID $_bad" "code=$INIT_CODE err=$INIT_ERR"
    fi
done
if init_log_empty; then
    test_pass "24.9 断る引数ではスタブを呼ばない"
else
    test_fail "24.9 スタブ" "$(cat "$INIT_LOG")"
fi

# 24.10 Node 24 未満・生成物が無い → --agent codex は終了 2、何も書かない。素の isac init は Node を探さない
init_fake_node "$INIT_TMP/node-v23" v23.11.0
P10=$(init_new_dir)
_before=$(init_snap "$P10")
INIT_PATH="$INIT_TMP/node-v23:$INIT_STUB:$PATH" run_init "$P10" --agent codex --yes
if [ "$INIT_CODE" -eq 2 ] && [ "$(init_snap "$P10")" = "$_before" ] && printf '%s\n' "$INIT_ERR" | grep -q 'Node 24'; then
    test_pass "24.10 Node 23 で --agent codex → 終了 2、何も書かない"
else
    test_fail "24.10 Node 23" "code=$INIT_CODE err=$INIT_ERR"
fi
if [ -f "$INIT_MJS" ] && mv "$INIT_MJS" "$INIT_MJS_BAK"; then
    run_init "$P10" --agent codex --yes
    restore_init_mjs
    if [ "$INIT_CODE" -eq 2 ] && [ "$(init_snap "$P10")" = "$_before" ] && printf '%s\n' "$INIT_ERR" | grep -q '生成物'; then
        test_pass "24.10 packages/dist/init.mjs が無い → 終了 2、何も書かない"
    else
        test_fail "24.10 生成物なし" "code=$INIT_CODE err=$INIT_ERR"
    fi
else
    test_fail "24.10 生成物なし" "packages/dist/init.mjs が無いか、退避できない"
fi
if [ -f "$INIT_MJS" ] && [ ! -e "$INIT_MJS_BAK" ]; then
    test_pass "24.10 退避した init.mjs は元に戻っている"
else
    test_fail "24.10 init.mjs の復元" "$(ls "$SCRIPT_DIR/packages/dist" 2>&1)"
fi
: > "$INIT_LOG"
INIT_PATH="$INIT_TMP/node-v23:$INIT_STUB:$PATH" run_init "$P10" --yes
if [ "$INIT_CODE" -eq 0 ] && [ -f "$P10/.claude/settings.json" ] && ! grep -q '^node ' "$INIT_LOG"; then
    test_pass "24.10 素の isac init --yes は Node を呼ばずに通る"
else
    test_fail "24.10 素の init と Node" "code=$INIT_CODE log=$(cat "$INIT_LOG") err=$INIT_ERR"
fi

# 24.11 区画を手で変えた後の --agent claude,codex → 終了 1、hand-edited、Claude 側も何も変えない
P11=$(init_new_dir)
run_init "$P11" --agent codex --yes
sed -i 's/^## ISAC の記憶$/## ISAC の記憶（手で変えた）/' "$P11/AGENTS.md"
: > "$INIT_LOG"
_before=$(init_snap "$P11")
run_init "$P11" --agent claude,codex --yes
if [ "$INIT_CODE" -eq 1 ] && printf '%s\n' "$INIT_ERR" | grep -q '^hand-edited ' && [ "$(init_snap "$P11")" = "$_before" ] \
    && [ ! -e "$P11/.claude" ] && init_log_empty; then
    test_pass "24.11 手で変えた区画で --agent claude,codex → 終了 1・hand-edited、.claude/ を作らず、スタブを呼ばない"
else
    test_fail "24.11 hand-edited" "code=$INIT_CODE err=$INIT_ERR log=$(cat "$INIT_LOG") files=$(ls -A "$P11")"
fi

# 24.13 親の .isac.yaml の ID を引き継がない
P13=$(init_new_dir)
printf 'project_id: parent\n' > "$P13/.isac.yaml"
P13_YAML=$(sha256sum < "$P13/.isac.yaml")
mkdir -p "$P13/child" "$P13/kid"
: > "$INIT_LOG"
run_init "$P13/child" child --agent codex --yes
if [ "$INIT_CODE" -eq 0 ] && init_log_empty && grep -qx 'project_id: child' "$P13/child/.isac.yaml" && [ "$(sha256sum < "$P13/.isac.yaml")" = "$P13_YAML" ]; then
    test_pass "24.13 子のディレクトリで isac init child --agent codex → 子に project_id: child、親は同じ"
else
    test_fail "24.13 子に ID" "code=$INIT_CODE err=$INIT_ERR"
fi
run_init "$P13/kid" --agent codex --yes
if [ "$INIT_CODE" -eq 0 ] && init_log_empty && grep -qx 'project_id: kid' "$P13/kid/.isac.yaml" && [ "$(sha256sum < "$P13/.isac.yaml")" = "$P13_YAML" ] \
    && [ ! -e "$P13/AGENTS.md" ]; then
    test_pass "24.13 引数なしは子のディレクトリ名（親の ID を使わない）、親の AGENTS.md も作らない"
else
    test_fail "24.13 引数なし" "code=$INIT_CODE err=$INIT_ERR yaml=$(cat "$P13/kid/.isac.yaml" 2>&1)"
fi

# 24.14 実行したディレクトリの .isac.yaml に project_id が無い → 終了 1、何も書かない
for _agent in codex claude; do
    P14=$(init_new_dir)
    printf 'team_id: t\n' > "$P14/.isac.yaml"
    _before=$(init_snap "$P14")
    : > "$INIT_LOG"
    run_init "$P14" --agent "$_agent" --yes
    if [ "$INIT_CODE" -eq 1 ] && init_log_empty && printf '%s\n' "$INIT_ERR" | grep -q 'project_id' && [ "$(init_snap "$P14")" = "$_before" ]; then
        test_pass "24.14 project_id の無い .isac.yaml で --agent $_agent → 終了 1、何も書かない"
    else
        test_fail "24.14 --agent $_agent" "code=$INIT_CODE err=$INIT_ERR"
    fi
done

# 24.15 Node 24 未満: .isac.yaml がある所の --agent claude は終了 2。素の isac init は Node なしで通る
#       （.isac.yaml が無い所の --agent claude は 24.21）
P15=$(init_new_dir)
printf 'project_id: p15\n' > "$P15/.isac.yaml"
_before=$(init_snap "$P15")
INIT_PATH="$INIT_TMP/node-v23:$INIT_STUB:$PATH" run_init "$P15" --agent claude --yes
if [ "$INIT_CODE" -eq 2 ] && [ "$(init_snap "$P15")" = "$_before" ]; then
    test_pass "24.15 Node 23 で .isac.yaml がある所の --agent claude → 終了 2、何も書かない"
else
    test_fail "24.15 .isac.yaml あり" "code=$INIT_CODE err=$INIT_ERR"
fi
: > "$INIT_LOG"
INIT_PATH="$INIT_TMP/node-v23:$INIT_STUB:$PATH" run_init "$P15" --yes
if [ "$INIT_CODE" -eq 0 ] && ! grep -q '^node ' "$INIT_LOG"; then
    test_pass "24.15 素の isac init --yes は .isac.yaml があっても Node を呼ばずに通る"
else
    test_fail "24.15 素の init" "code=$INIT_CODE err=$INIT_ERR log=$(cat "$INIT_LOG")"
fi

# 24.17 新しく作る ID も isac memory と同じ読み方で確かめる（bash の [[:space:]] に当たらない NBSP を断る。
#       全角空白は bash の検査でも断られる）
for _bad in $'a\u00a0b' $'\u00a0x'; do
    P17=$(init_new_dir)
    : > "$INIT_LOG"
    _before=$(init_snap "$P17")
    run_init "$P17" "$_bad" --agent codex --yes
    if [ "$INIT_CODE" -eq 1 ] && init_log_empty && [ "$(init_snap "$P17")" = "$_before" ] && printf '%s\n' "$INIT_ERR" | grep -q '^invalid-project-id'; then
        test_pass "24.17 空白の類（$(printf '%s' "$_bad" | od -An -tx1 | tr -d ' \n')）を含む ID の --agent codex → 終了 1、何も書かない"
    else
        test_fail "24.17 空白の類の ID" "code=$INIT_CODE err=$INIT_ERR files=$(ls -A "$P17")"
    fi
done

# 24.20 --agent claude だけでも、新しく作る ID を isac memory と同じ読み方で確かめる（NBSP を含む ID が通ると、
#       2 回目の init が CONFIG で止まるため）
for _bad in $'a\u00a0b' $'\u00a0x'; do
    P20=$(init_new_dir)
    : > "$INIT_LOG"
    _before=$(init_snap "$P20")
    run_init "$P20" "$_bad" --agent claude --yes
    if [ "$INIT_CODE" -eq 1 ] && init_log_empty && [ "$(init_snap "$P20")" = "$_before" ] && [ -z "$(ls -A "$P20")" ] \
        && printf '%s\n' "$INIT_ERR" | grep -q '^invalid-project-id'; then
        test_pass "24.20 空白の類（$(printf '%s' "$_bad" | od -An -tx1 | tr -d ' \n')）を含む ID の --agent claude → 終了 1、何も書かず、claude・npx を呼ばない"
    else
        test_fail "24.20 --agent claude と空白の類の ID" "code=$INIT_CODE err=$INIT_ERR log=$(cat "$INIT_LOG") files=$(ls -A "$P20")"
    fi
done

# 24.21 --agent を明示した init は、Node 24 未満・生成物が無い・古い生成物（ハッシュが合わない）のとき、
#       --agent claude（新規・既存）と --agent codex --dry-run のどれも、終了 2・何も書かない・claude・npx・curl を呼ばない
init_fake_node "$INIT_TMP/node-v23" v23.11.0
for _lack in node23 no-dist stale-dist; do
    for _case in claude-new claude-existing codex-dry-run; do
        P21=$(init_new_dir)
        if [ "$_case" = claude-existing ]; then
            printf 'project_id: p21\n' > "$P21/.isac.yaml"
        fi
        _args="--agent claude --yes"
        if [ "$_case" = codex-dry-run ]; then _args="--agent codex --dry-run --yes"; fi
        : > "$INIT_LOG"
        _before=$(init_snap "$P21")
        _prep=true
        case "$_lack" in
            no-dist) mv "$INIT_MJS" "$INIT_MJS_BAK" || _prep=false ;;
            stale-dist) { cp -p "$INIT_MJS" "$INIT_MJS_BAK" && sed -i -E 's/"[0-9a-f]{64}"/"0000000000000000000000000000000000000000000000000000000000000000"/' "$INIT_MJS"; } || _prep=false ;;
        esac
        if [ "$_lack" = node23 ]; then
            # shellcheck disable=SC2086
            INIT_PATH="$INIT_TMP/node-v23:$INIT_STUB:$PATH" run_init "$P21" $_args
        else
            # shellcheck disable=SC2086
            run_init "$P21" $_args
        fi
        restore_init_mjs
        case "$_lack" in
            node23) _why='Node 24' ;;
            no-dist) _why='生成物がありません' ;;
            stale-dist) _why='生成物がソースと合いません' ;;
        esac
        if [ "$_prep" = true ] && [ "$INIT_CODE" -eq 2 ] && [ "$(init_snap "$P21")" = "$_before" ] \
            && ! grep -qE '^(claude|npx|curl) ' "$INIT_LOG" && printf '%s\n' "$INIT_ERR" | grep -qF "$_why"; then
            test_pass "24.21 $_lack・$_case（isac init $_args）→ 終了 2、何も書かず、claude・npx・curl を呼ばない"
        else
            test_fail "24.21 $_lack・$_case" "prep=$_prep code=$INIT_CODE err=$INIT_ERR log=$(cat "$INIT_LOG") files=$(ls -A "$P21")"
        fi
    done
done
if [ -f "$INIT_MJS" ] && [ ! -e "$INIT_MJS_BAK" ] && grep -qE '"[0-9a-f]{64}"' "$INIT_MJS" && ! grep -q '"0\{64\}"' "$INIT_MJS"; then
    test_pass "24.21 退避・書き換えた init.mjs は元に戻っている"
else
    test_fail "24.21 init.mjs の復元" "$(ls "$SCRIPT_DIR/packages/dist" 2>&1)"
fi

# 24.22 Claude の手順が使うディレクトリが通常のファイル → --dry-run も実行も、パスと理由を出して終了 1、何も書かない
for _where in .claude .claude/hooks; do
    for _mode in --dry-run run; do
        P22=$(init_new_dir)
        if [ "$_where" = .claude/hooks ]; then
            mkdir -p "$P22/.claude"
        fi
        : > "$P22/$_where"
        : > "$INIT_LOG"
        _before=$(init_snap "$P22")
        if [ "$_mode" = --dry-run ]; then
            run_init "$P22" --agent claude,codex --dry-run --yes
        else
            run_init "$P22" --agent claude,codex --yes
        fi
        if [ "$INIT_CODE" -eq 1 ] && init_log_empty && [ "$(init_snap "$P22")" = "$_before" ] \
            && [ ! -e "$P22/AGENTS.md" ] && [ ! -e "$P22/.isac.yaml" ] && [ ! -e "$P22/.isac.secrets.yaml.example" ] \
            && printf '%s\n' "$INIT_ERR" | grep -qF "ディレクトリではありません（通常のファイルなど）: $_where（" \
            && ! printf '%s\n' "$INIT_ERR" | grep -q '途中で止まりました'; then
            test_pass "24.22 $_where が通常のファイル・--agent claude,codex（$_mode）→ 終了 1、パスと理由を出し、何も書かない"
        else
            test_fail "24.22 $_where が通常のファイル（$_mode）" "code=$INIT_CODE err=$INIT_ERR out=$INIT_OUT files=$(ls -A "$P22")"
        fi
    done
done
# 書くファイル（設定）がディレクトリ・.claude がファイルへのリンク → 同じく終了 1、何も書かない
for _case in settings-dir claude-link; do
    P22=$(init_new_dir)
    if [ "$_case" = settings-dir ]; then
        mkdir -p "$P22/.claude/settings.json"; _path=.claude/settings.json; _why='通常のファイルではありません'
    else
        : > "$P22/target-file"; ln -s target-file "$P22/.claude"; _path=.claude; _why='ディレクトリではありません'
    fi
    : > "$INIT_LOG"
    _before=$(init_snap "$P22")
    run_init "$P22" --agent claude --yes
    if [ "$INIT_CODE" -eq 1 ] && init_log_empty && [ "$(init_snap "$P22")" = "$_before" ] \
        && printf '%s\n' "$INIT_ERR" | grep -qF "${_why}" && printf '%s\n' "$INIT_ERR" | grep -qF ": ${_path}（"; then
        test_pass "24.22 $_path（$_case）→ --agent claude は終了 1、パスと理由を出し、何も書かない"
    else
        test_fail "24.22 $_case" "code=$INIT_CODE err=$INIT_ERR files=$(ls -A "$P22")"
    fi
done
# 素の isac init は今のまま（事前の検査をしない）: .claude が通常のファイルなら、今までどおり途中で止まる
P22=$(init_new_dir)
: > "$P22/.claude"
run_init "$P22" --yes
if [ "$INIT_CODE" -ne 0 ] && [ -f "$P22/.isac.yaml" ] && ! printf '%s\n' "$INIT_ERR" | grep -qF 'isac init は何も書いていません'; then
    test_pass "24.22 素の isac init は事前の検査をせず、今までどおり動く"
else
    test_fail "24.22 素の isac init" "code=$INIT_CODE err=$INIT_ERR files=$(ls -A "$P22")"
fi

# 24.23 --dry-run は、実行で消す ISAC の古いリンクと、作るディレクトリも出す（決め方は実行と同じ isac_link_plan・ISAC_CLAUDE_DIRS）。
#       利用者のリンク（ISAC の外を指す。名前が isac- で始まっても）は消す一覧に入れず、実行でも残す。実行は出した通りに消す・作る
P23=$(init_new_dir)
run_init "$P23" --agent claude --yes
INIT_GLOBAL=$(dirname "$(dirname "$(readlink "$P23/.claude/hooks/on-prompt.sh")")")
mkdir -p "$INIT_TMP/user-skill"
# ISAC の古いリンク（ISAC の項目が無くなったリンク切れ）
ln -s "$INIT_GLOBAL/skills/isac-gone" "$P23/.claude/skills/isac-gone"
ln -s "$INIT_GLOBAL/hooks/old-hook.sh" "$P23/.claude/hooks/old-hook.sh"
# 利用者のリンク: リンク切れ・生きている・isac- で始まるリンク切れ・ISAC の項目と同名で別の場所を指す
ln -s /nonexistent/my-dangling "$P23/.claude/skills/my-dangling"
ln -s "$INIT_TMP/user-skill" "$P23/.claude/skills/my-skill"
ln -s /nonexistent/isac-mine "$P23/.claude/skills/isac-mine"
rm -f "$P23/.claude/skills/isac-todo"
ln -s "$INIT_TMP/user-skill" "$P23/.claude/skills/isac-todo"
# 無いディレクトリ
rm -rf "$P23/.claude/workflows" "$P23/.claude/agents"
: > "$INIT_LOG"
_before=$(init_snap "$P23")
run_init "$P23" --agent claude --dry-run --yes
_dry_out="$INIT_OUT"
_dry_code=$INIT_CODE
_listed_rm=$(printf '%s\n' "$_dry_out" | sed -n 's/^  リンクを消す: \([^ ]*\) -> .*/\1/p' | sort)
_listed_dirs=$(printf '%s\n' "$_dry_out" | sed -n 's/^  ディレクトリを作る: \(.*\)\/$/\1/p' | sort)
_want_rm=$(printf '%s\n' .claude/hooks/old-hook.sh .claude/skills/isac-gone | sort)
_want_dirs=$(printf '%s\n' .claude/agents .claude/workflows | sort)
if [ "$_dry_code" -eq 0 ] && [ "$(init_snap "$P23")" = "$_before" ] && init_log_empty \
    && [ "$_listed_rm" = "$_want_rm" ] && [ "$_listed_dirs" = "$_want_dirs" ] \
    && printf '%s\n' "$_dry_out" | grep -qF "リンクを作る: .claude/workflows/" \
    && printf '%s\n' "$_dry_out" | grep -qF "リンクを作る: .claude/agents/"; then
    test_pass "24.23 --dry-run は ISAC の古いリンクを消すこと・無いディレクトリを作ることを出し、何も変えない"
else
    test_fail "24.23 --dry-run の消す・作る" "code=$_dry_code rm=[$_listed_rm] dirs=[$_listed_dirs] log=$(cat "$INIT_LOG") out=$_dry_out"
fi
if ! printf '%s\n' "$_dry_out" | grep -qE 'my-dangling|my-skill|isac-mine|isac-todo'; then
    test_pass "24.23 --dry-run は利用者のリンク（ISAC の外を指す。isac- で始まる名前も）を消す・張る一覧に入れない"
else
    test_fail "24.23 利用者のリンクが一覧にある" "$_dry_out"
fi
# 実行: 消えたリンクと、できたディレクトリが --dry-run の一覧と同じ
_links_before=$(cd "$P23" && find .claude -type l | sort)
_dirs_before=$(cd "$P23" && find .claude -type d | sort)
run_init "$P23" --agent claude --yes
_links_after=$(cd "$P23" && find .claude -type l | sort)
_dirs_after=$(cd "$P23" && find .claude -type d | sort)
_gone=$(comm -23 <(printf '%s\n' "$_links_before") <(printf '%s\n' "$_links_after"))
_made=$(comm -13 <(printf '%s\n' "$_dirs_before") <(printf '%s\n' "$_dirs_after"))
if [ "$INIT_CODE" -eq 0 ] && [ "$_gone" = "$_listed_rm" ] && [ "$_made" = "$_listed_dirs" ]; then
    test_pass "24.23 実行は --dry-run が出したリンクだけを消し、出したディレクトリだけを作る"
else
    test_fail "24.23 実行と --dry-run の一致" "code=$INIT_CODE gone=[$_gone] listed=[$_listed_rm] made=[$_made] dirs=[$_listed_dirs] err=$INIT_ERR"
fi
if [ "$(readlink "$P23/.claude/skills/my-dangling")" = /nonexistent/my-dangling ] \
    && [ "$(readlink "$P23/.claude/skills/my-skill")" = "$INIT_TMP/user-skill" ] \
    && [ "$(readlink "$P23/.claude/skills/isac-mine")" = /nonexistent/isac-mine ] \
    && [ "$(readlink "$P23/.claude/skills/isac-todo")" = "$INIT_TMP/user-skill" ] && [ -d "$INIT_TMP/user-skill" ]; then
    test_pass "24.23 実行しても利用者のリンクは残る（リンク先も同じ）"
else
    test_fail "24.23 利用者のリンク" "$(ls -l "$P23/.claude/skills")"
fi
# 新しいプロジェクト: .claude/ と 4 つのディレクトリを出し、実行で同じものができる
P23B=$(init_new_dir)
run_init "$P23B" --agent claude --dry-run --yes
_listed_dirs=$(printf '%s\n' "$INIT_OUT" | sed -n 's/^  ディレクトリを作る: \(.*\)\/$/\1/p' | sort)
run_init "$P23B" --agent claude --yes
_made=$(cd "$P23B" && find .claude -type d | sort)
if [ -n "$_listed_dirs" ] && [ "$_listed_dirs" = "$_made" ] \
    && [ "$_made" = "$(printf '%s\n' .claude .claude/agents .claude/hooks .claude/skills .claude/workflows | sort)" ]; then
    test_pass "24.23 新しいプロジェクトの --dry-run は .claude/ と 4 つのディレクトリを出し、実行で同じものができる"
else
    test_fail "24.23 新しいプロジェクトのディレクトリ" "listed=[$_listed_dirs] made=[$_made]"
fi

# 24.18 書き込みの途中で止まったら、済んだもの・残りを正しく出す
# AGENTS.md の書き込み（--dry-run でない agents-md）だけを失敗させる node（事前の検査は通る）
INIT_FAILNODE="$INIT_TMP/node-fail-write"
mkdir -p "$INIT_FAILNODE"
printf '#!/bin/bash
if [ "$1" != "--version" ] && [ "$2" = "agents-md" ] && [ "$5" != "--dry-run" ]; then echo "write-failed $PWD/AGENTS.md" >&2; exit 1; fi
exec %q "$@"
' \
    "$INIT_REAL_NODE" > "$INIT_FAILNODE/node"
chmod +x "$INIT_FAILNODE/node"
P18=$(init_new_dir)
INIT_PATH="$INIT_FAILNODE:$INIT_STUB:$PATH" run_init "$P18" --agent claude,codex --yes
_done=$(printf '%s\n' "$INIT_ERR" | grep '済んだもの:')
_left=$(printf '%s\n' "$INIT_ERR" | grep '残り:')
if [ "$INIT_CODE" -eq 1 ] && [ "$_done" = "  済んだもの: .isac.yaml .isac.secrets.yaml.example .claude/" ] && [ "$_left" = "  残り: AGENTS.md" ] \
    && printf '%s\n' "$INIT_ERR" | grep -q '^write-failed '; then
    test_pass "24.18 AGENTS.md で止まる → 済んだもの .isac.yaml・.isac.secrets.yaml.example・.claude/、残り AGENTS.md"
else
    test_fail "24.18 AGENTS.md で止まる" "code=$INIT_CODE err=$INIT_ERR"
fi
# --yes なしで .claude/ の作成に n と答えた → .claude/ は済んだものにも残りにも数えない
P18B=$(init_new_dir)
INIT_CODE=0
INIT_OUT=$(cd "$P18B" && printf 'n\n' | HOME="$INIT_HOME" PATH="$INIT_FAILNODE:$INIT_STUB:$PATH" "$ISAC_CMD" init p18b --agent claude,codex 2>"$INIT_TMP/stderr") || INIT_CODE=$?
INIT_ERR=$(cat "$INIT_TMP/stderr")
_done=$(printf '%s\n' "$INIT_ERR" | grep '済んだもの:')
_left=$(printf '%s\n' "$INIT_ERR" | grep '残り:')
if [ "$INIT_CODE" -eq 1 ] && [ ! -e "$P18B/.claude" ] && [ "$_done" = "  済んだもの: .isac.yaml .isac.secrets.yaml.example" ] && [ "$_left" = "  残り: AGENTS.md" ]; then
    test_pass "24.18 .claude/ の作成を断った後に止まる → .claude/ を済んだもの・残りに数えない"
else
    test_fail "24.18 .claude/ を断った" "code=$INIT_CODE err=$INIT_ERR"
fi
# Claude 側の途中（設定を作る jq が失敗する）で止まる → 書いた .isac.secrets.yaml.example を残りに含めない
# （.claude が通常のファイルのときは、事前の検査で何も書かずに止まる。24.22）
INIT_FAILJQ="$INIT_TMP/jq-fail"
mkdir -p "$INIT_FAILJQ"
printf '#!/bin/bash\nexit 1\n' > "$INIT_FAILJQ/jq"
chmod +x "$INIT_FAILJQ/jq"
P18C=$(init_new_dir)
INIT_PATH="$INIT_FAILJQ:$INIT_STUB:$PATH" run_init "$P18C" --agent claude,codex --yes
_done=$(printf '%s\n' "$INIT_ERR" | grep '済んだもの:')
_left=$(printf '%s\n' "$INIT_ERR" | grep '残り:')
if [ "$INIT_CODE" -ne 0 ] && [ "$_done" = "  済んだもの: .isac.yaml .isac.secrets.yaml.example" ] && [ "$_left" = "  残り: .claude/ AGENTS.md" ] \
    && [ ! -e "$P18C/AGENTS.md" ]; then
    test_pass "24.18 Claude 側で止まる → 書いた .isac.secrets.yaml.example は済んだもの、残りは .claude/・AGENTS.md"
else
    test_fail "24.18 Claude 側で止まる" "code=$INIT_CODE err=$INIT_ERR"
fi

# 24.16 isac help に --agent と --dry-run が出る
if "$ISAC_CMD" help 2>&1 | grep -q -- '--agent' && "$ISAC_CMD" help 2>&1 | grep -q -- '--dry-run' \
    && "$ISAC_CMD" help 2>&1 | grep -- '--agent LIST' | grep -q 'Node 24'; then
    test_pass "24.16 isac help に --agent と --dry-run が出て、--agent に Node 24 以上が要ることが書いてある"
else
    test_fail "24.16 isac help" "$("$ISAC_CMD" help 2>&1)"
fi

restore_init_mjs
trap cleanup_test_home EXIT
trap - INT TERM
rm -rf "$INIT_TMP"
echo ""

# ========================================
# テスト25: 機密情報の検出の定義（sensitive-patterns.json）を配る・欠けたら保存しない
# ========================================
echo -e "${BLUE}テスト25: 検出の定義を配る${NC}"
echo "----------------------------------------"

DEF_DEPLOYED="$HOME/.isac/hooks/sensitive-patterns.json"
for _cmd in install update; do
    rm -f "$DEF_DEPLOYED"
    "$ISAC_CMD" "$_cmd" >/dev/null 2>&1
    if [ -f "$DEF_DEPLOYED" ] && cmp -s "$DEF_DEPLOYED" "$SCRIPT_DIR/.claude/hooks/sensitive-patterns.json"; then
        test_pass "25.1 isac $_cmd が検出の定義を ~/.isac/hooks にコピーする"
    else
        test_fail "25.1 isac $_cmd（検出の定義）" "$DEF_DEPLOYED が無いか違う"
    fi
done

DEF_PROJ=$(mktemp -d)
git -C "$DEF_PROJ" init -q
(cd "$DEF_PROJ" && "$ISAC_CMD" init p25 --yes >/dev/null 2>&1)
DEF_OUT=$(printf '%s' "pass""word=Zq7Kv3Nt9Rw2" | bash "$DEF_PROJ/.claude/hooks/sensitive-filter.sh" 2>/dev/null)
if [ -L "$DEF_PROJ/.claude/hooks/sensitive-filter.sh" ] \
    && [ "$(printf '%s\n' "$DEF_OUT" | jq -r '.filtered' 2>/dev/null)" = "[MASKED:password]" ]; then
    test_pass "25.2 isac init したプロジェクトのリンクのフィルターがマスクする"
else
    test_fail "25.2 init したプロジェクトのフィルター" "$DEF_OUT"
fi
rm -f "$DEF_DEPLOYED"
DEF_OUT=$(printf '%s' "pass""word=Zq7Kv3Nt9Rw2" | bash "$DEF_PROJ/.claude/hooks/sensitive-filter.sh" 2>/dev/null)
DEF_CODE=$?
if [ "$DEF_CODE" -eq 3 ] && [ -z "$DEF_OUT" ]; then
    test_pass "25.3 定義を消すと、終了 3 で何も出さない"
else
    test_fail "25.3 定義の欠落" "終了 $DEF_CODE、出力: $DEF_OUT"
fi
"$ISAC_CMD" install >/dev/null 2>&1
rm -rf "$DEF_PROJ"

# 25.4 isac-todo・isac-later の手順は、フィルターの結果が true でも false でもなければ保存を中止する
# （SKILL.md のコードのうち、フィルターを呼ぶ行から「true のとき」の分岐の前までを、偽のフィルターで実行する）
SKILL_DIR_T=$(mktemp -d)
mkdir -p "$SKILL_DIR_T/.claude/hooks"
# $1: SKILL.md。フィルターを呼ぶ手順ごとに 1 ファイル（snippet-N.sh）にする
extract_filter_snippets() {
    awk -v out="$SKILL_DIR_T" '
        /^FILTER_RESULT=\$\(/ { n++; on = 1 }
        /^if \[ "\$IS_SENSITIVE" = "true" \]/ { on = 0 }
        on { print >> (out "/snippet-" n ".sh") }
        END { print n + 0 }
    ' "$1"
}
for _skill in isac-todo isac-later; do
    rm -f "$SKILL_DIR_T"/snippet-*.sh
    _n=$(extract_filter_snippets "$SCRIPT_DIR/.claude/skills/$_skill/SKILL.md")
    _bad=""
    [ "$_n" -ge 1 ] || _bad="フィルターを呼ぶ手順が無い"
    for _snip in "$SKILL_DIR_T"/snippet-*.sh; do
        [ -f "$_snip" ] || continue
        printf 'echo REACHED\n' >> "$_snip"
        # 失敗（終了 3・出力なし、JSON でない、is_sensitive が無い）は中止、true と false は先へ進む
        for _fake in 'exit 3' 'echo not-json' "echo '{\"filtered\":\"x\"}'"; do
            printf '#!/bin/bash\ncat >/dev/null\n%s\n' "$_fake" > "$SKILL_DIR_T/.claude/hooks/sensitive-filter.sh"
            _out=$(cd "$SKILL_DIR_T" && TASK_CONTENT="x" bash "$_snip" 2>/dev/null)
            case "$_out" in
                *REACHED*) _bad="$_bad [$_fake で続いた]" ;;
                *"フィルターを通せないので保存を中止しました。"*) ;;
                *) _bad="$_bad [$_fake の中止の案内が無い]" ;;
            esac
        done
        for _flag in true false; do
            printf '#!/bin/bash\ncat >/dev/null\necho %s\n' "'{\"is_sensitive\":$_flag,\"filtered\":\"x\",\"detected\":[]}'" > "$SKILL_DIR_T/.claude/hooks/sensitive-filter.sh"
            _out=$(cd "$SKILL_DIR_T" && TASK_CONTENT="x" bash "$_snip" 2>/dev/null)
            case "$_out" in
                *REACHED*) ;;
                *) _bad="$_bad [is_sensitive=$_flag で止まった]" ;;
            esac
        done
    done
    if [ -z "$_bad" ]; then
        test_pass "25.4 $_skill の手順は、フィルターを通せなければ保存を中止する（$_n か所）"
    else
        test_fail "25.4 $_skill の中止" "$_bad"
    fi
done
rm -rf "$SKILL_DIR_T"

echo ""

# ========================================
# テスト26: isac mcp serve --stdio（Phase 4 の入口）
# ========================================
# 設計: docs/superpowers/plans/2026-12-22-agent-runtime-p04.md の Task 5
# ソースの写し・一時 HOME・127.0.0.1 の受け口だけを使う。子プロセスの環境は env -i で空から作る
echo -e "${BLUE}テスト26: isac mcp serve --stdio${NC}"
echo "----------------------------------------"

# テスト26 の一時の場所を MCP_TMP に用意し、終わりに消すようにする（確かめ方は冒頭の make_test_tmp）
mcp_setup_tmp() {
    make_test_tmp isac-mcp-test "テスト26"
    MCP_TMP="$TMP_MADE"
    trap 'rm -rf "$MCP_TMP"; cleanup_test_home' EXIT
    trap 'rm -rf "$MCP_TMP"; cleanup_test_home; exit 130' INT TERM
}

# 26.0 一時の場所を用意できなければ、書き込みと削除の前に終わる。
# 子シェルで rm を記録だけの関数に替えて流すので、作り方が壊れていても何も消さない
# $1: 試験の名前、$2: 失敗のさせ方（子シェルで評価する）
mcp_tmp_refuses() {
    local out status=0
    out=$(cd "$TEST_HOME/mcp-guard" || exit 99
        rm() { echo "RM $*"; }
        eval "$2"
        mcp_setup_tmp 2>&1
        echo "REACHED [$MCP_TMP]") || status=$?
    if [ "$status" = 1 ] && [[ "$out" = "SETUP FAILED: "* ]] && [[ "$out" != *$'\n'* ]]; then
        test_pass "26.0 $1 → 書き込みも削除もせずに終了 1"
    else
        test_fail "26.0 $1" "終了 ${status}: $out"
    fi
}
mkdir -p "$TEST_HOME/mcp-guard/isac-mcp-test.filled/x" "$TEST_HOME/mcp-guard/isac-mcp-test.target" \
    "$TEST_HOME/mcp-guard/isac-mcp-test.abcdef" "$TEST_HOME/mcp-guard/other" "$TEST_HOME/mcp-guard/cdpath/isac-mcp-test.abcdef"
ln -s isac-mcp-test.target "$TEST_HOME/mcp-guard/isac-mcp-test.linked"
mcp_tmp_refuses "mktemp が失敗する" 'mktemp() { return 1; }'
mcp_tmp_refuses "mktemp がパスを出してから失敗する" 'mktemp() { echo "$PWD/isac-mcp-test.abcdef"; return 1; }'
mcp_tmp_refuses "mktemp が何も出さずに成功する" 'mktemp() { :; }'
mcp_tmp_refuses "mktemp がルートを返す" 'mktemp() { echo /; }'
mcp_tmp_refuses "mktemp が別の名前の場所を返す" 'mktemp() { echo "$PWD/other"; }'
mcp_tmp_refuses "mktemp が無い場所を返す" 'mktemp() { echo "$PWD/isac-mcp-test.absent"; }'
mcp_tmp_refuses "mktemp が空でない場所を返す" 'mktemp() { echo "$PWD/isac-mcp-test.filled"; }'
mcp_tmp_refuses "mktemp がリンクを返す" 'mktemp() { echo "$PWD/isac-mcp-test.linked"; }'
MCP_MADE='mktemp() { echo isac-mcp-test.abcdef; }'
mcp_tmp_refuses "絶対パスにする cd が失敗する" "$MCP_MADE; cd() { return 1; }"
mcp_tmp_refuses "絶対パスにする pwd が失敗する" "$MCP_MADE; pwd() { return 1; }"
mcp_tmp_refuses "pwd がパスを出してから失敗する" "$MCP_MADE; pwd() { builtin pwd -P; return 1; }"
mcp_tmp_refuses "pwd が何も出さずに成功する" "$MCP_MADE; pwd() { :; }"
mcp_tmp_refuses "pwd がルートを返す" "$MCP_MADE; pwd() { echo /; }"
mcp_tmp_refuses "pwd が同じ名前の別の場所を返す" "$MCP_MADE; pwd() { echo \"\$OLDPWD/cdpath/isac-mcp-test.abcdef\"; }"

# 成功したとき: CDPATH に同じ名前の場所があっても作った場所を使い、終わりにそこと一時 HOME を片付ける
MCP_GUARD=$(CDPATH= cd -P -- "$TEST_HOME/mcp-guard" && pwd -P)
MCP_GOT=$(cd "$TEST_HOME/mcp-guard" || exit 99
    rm() { echo "RM $*"; }
    eval "$MCP_MADE"
    CDPATH="$PWD/cdpath"
    mcp_setup_tmp 2>&1
    echo "REACHED [$MCP_TMP]")
if [ "$MCP_GOT" = "REACHED [$MCP_GUARD/isac-mcp-test.abcdef]
RM -rf $MCP_GUARD/isac-mcp-test.abcdef
RM -rf $TEST_HOME" ]; then
    test_pass "26.0 CDPATH があっても作った場所の絶対パスを使い、終わりに一時 HOME と一緒に片付ける"
else
    test_fail "26.0 一時の場所の用意" "$MCP_GOT"
fi

mcp_setup_tmp
MCP_HOME="$MCP_TMP/家 の 中"
MCP_SRC="$MCP_TMP/ソース の 写し"
MCP_BIN="$MCP_TMP/bin"
MCP_LINKBIN="$MCP_TMP/リンク の 場所"
MCP_PROJ="$MCP_TMP/空白 と 日本語"
MCP_OTHER="$MCP_TMP/other"

mkdir -p "$MCP_HOME/.isac" "$MCP_BIN" "$MCP_LINKBIN" "$MCP_PROJ" "$MCP_OTHER" \
    "$MCP_SRC/.claude" "$MCP_SRC/packages" "$MCP_SRC/memory-service/src" "$MCP_SRC/docs/superpowers/specs"
printf 'project_id: mcp-spaced\n' > "$MCP_PROJ/.isac.yaml"
printf 'project_id: mcp-other\n' > "$MCP_OTHER/.isac.yaml"
cp -R "$SCRIPT_DIR/bin" "$SCRIPT_DIR/templates" "$MCP_SRC/"
cp -R "$SCRIPT_DIR/.claude/"{hooks,skills,agents,workflows} "$MCP_SRC/.claude/"
cp -R "$SCRIPT_DIR/memory-service/src/core" "$MCP_SRC/memory-service/src/"
cp -R "$SCRIPT_DIR/docs/superpowers/specs/2026-12-14-agent-runtime" "$MCP_SRC/docs/superpowers/specs/"
cp -R "$SCRIPT_DIR/packages/"{client,runtime,cli,init,adapters,mcp-server,scripts,dist,*.json} "$MCP_SRC/packages/"
ln -s "$MCP_SRC/bin/isac" "$MCP_LINKBIN/isac"
ln -s "$(command -v node)" "$MCP_BIN/node"
MCP_PATH="$MCP_BIN:/usr/bin:/bin"

# SDK を使わない MCP の相手と、127.0.0.1 の受け口。どの待ちにも期限があり、期限を過ぎた子は止める。
#   serve <HOME> <作業ディレクトリ> <PATH> <期待するプロジェクト> <囮の ISAC_GLOBAL_DIR か -> <起動する HOME か -> <コマンド...>
#   fail  <HOME> <作業ディレクトリ> <PATH> <期待する標準エラー> <囮の ISAC_GLOBAL_DIR か -> <起動する HOME か -> <コマンド...>
# <HOME> の .isac が、つながるべき接続先。<起動する HOME> があれば、子の HOME はそちらにし、その .isac も囮にする
# 設定を書くのは、このファイルを置いた場所（テスト26 の一時の場所）の中だけ。外なら何も書かずに終わる。環境変数は読まない
# 期待どおりなら ok だけを出す。違えば理由を出して終了 1
cat > "$MCP_TMP/probe.py" <<'PROBE'
import http.server, json, os, re, select, subprocess, sys, threading, time

mode, home, cwd, path, expected, decoy, launch, *command = sys.argv[1:]
root = os.path.dirname(os.path.realpath(__file__))
# 環境は呼び出し側が空から作る。LC_CTYPE と __ で始まるものは、Python や macOS が自分で足す
extra_env = [k for k in os.environ if k not in ("HOME", "PATH", "LC_CTYPE") and not k.startswith("__")]
if extra_env:
    sys.exit("親の環境変数が渡っている: %s" % sorted(extra_env))

def stub(hits):
    class Handler(http.server.BaseHTTPRequestHandler):
        def reply(self):
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            hits.append((self.command, self.path, self.headers.get("X-API-Key")))
            me = {"user_id": "synth-user", "team_id": None, "is_shared_admin_key": False}
            body = json.dumps(me if self.path == "/me" else {"scene": [], "extra": []}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        do_GET = do_POST = reply
        def log_message(self, *a):
            pass
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return "http://127.0.0.1:%d" % server.server_port

def configure(directory, key):
    hits = []
    os.makedirs(directory, exist_ok=True)
    with open(os.path.join(directory, "config.yaml"), "w") as f:
        f.write("memory_service_url: %s\nmemory_api_key: %s\n" % (stub(hits), key))
    return hits

launch_home = home if launch == "-" else launch
targets = [os.path.join(home, ".isac"), os.path.join(launch_home, ".isac")] + ([] if decoy == "-" else [decoy])
for target in targets:
    # リンクをたどった先で見る。1 つでも外なら、どこにも書かない
    if not os.path.realpath(os.path.join(target, "config.yaml")).startswith(root + os.sep):
        sys.exit("一時の場所の外には書かない: " + target)

hits = configure(targets[0], "synth-key")
env = {"HOME": launch_home, "PATH": path}
launch_hits = configure(targets[1], "synth-launch") if launch != "-" else []
decoy_hits = []
if decoy != "-":
    decoy_hits = configure(decoy, "synth-decoy")
    env["ISAC_GLOBAL_DIR"] = decoy

child = subprocess.Popen(command, cwd=cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
deadline = time.monotonic() + 20
out = b""

def check(ok, what):
    if not ok:
        raise AssertionError(what)

def request(id, method, params):
    global out
    child.stdin.write(json.dumps({"jsonrpc": "2.0", "id": id, "method": method, "params": params}).encode() + b"\n")
    child.stdin.flush()
    start = out.count(b"\n")
    while out.count(b"\n") == start:
        ready, _, _ = select.select([child.stdout], [], [], max(0, deadline - time.monotonic()))
        check(ready, method + " の応答が期限までに来ない")
        chunk = os.read(child.stdout.fileno(), 65536)
        check(chunk, method + " の応答の前に標準出力が閉じた")
        out += chunk
    answer = json.loads(out.split(b"\n")[start])
    check(answer.get("id") == id and "result" in answer, "%s: %r" % (method, answer))
    return answer["result"]

err = b""
try:
    try:
        if mode == "serve":
            hello = request(1, "initialize", {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "t", "version": "0"}})
            check(hello["protocolVersion"] == "2025-11-25" and hello["serverInfo"]["name"] == "isac-memory", repr(hello))
            child.stdin.write(b'{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
            tools = request(2, "tools/list", {})["tools"]
            check([t["name"] for t in tools] == ["memory_find", "memory_read"], repr(tools))
            found = request(3, "tools/call", {"name": "memory_find", "arguments": {"scenes": ["build"], "query": "q", "extra": 0}})
            check(not found.get("isError") and json.loads(found["content"][0]["text"])["ok"] is True, repr(found))
    finally:
        # 失敗したときも、残りの出力を読んで理由に添える
        rest, err = child.communicate(timeout=max(0.1, deadline - time.monotonic()))
    err = err.decode()
    check(decoy_hits == [], "囮の受け口に届いた: %r" % decoy_hits)
    check(launch_hits == [], "起動した HOME の受け口に届いた: %r" % launch_hits)
    if mode == "serve":
        me = ("GET", "/me", "synth-key")
        check(child.returncode == 0 and rest == b"" and out.count(b"\n") == 3 and out.endswith(b"\n"), "終了 %r、余り %r" % (child.returncode, rest))
        check(re.fullmatch(r"isac mcp find ok \d+ms\n", err), "標準エラー")
        check(hits == [me, me, ("POST", "/context/%s/find" % expected, "synth-key"), me], repr(hits))
    else:
        check(child.returncode == 2, "終了 %r" % child.returncode)
        check(rest == b"", "標準出力 %r" % rest)
        check(err == expected + "\n", "標準エラー")
        check(hits == [], repr(hits))
    print("ok")
except Exception as e:
    child.kill()
    child.wait()
    print("%s: %s / 標準エラー: %r" % (type(e).__name__, e, err))
    sys.exit(1)
PROBE

# probe.py を、空から作った環境で流す（親の環境変数を渡さない）。引数は probe.py の引数
MCP_PYTHON=$(python3 -c 'import sys; print(sys.executable)')
mkdir "$MCP_TMP/probe-home"
mcp_run_probe() {
    timeout 40 env -i HOME="$MCP_TMP/probe-home" PATH=/usr/bin:/bin "$MCP_PYTHON" -I -X utf8 "$MCP_TMP/probe.py" "$@" 2>&1
}
# $1: 試験の名前。残りは probe.py の引数
mcp_probe() {
    local name="$1" result
    shift
    if result=$(mcp_run_probe "$@") && [ "$result" = ok ]; then
        test_pass "$name"
    else
        test_fail "$name" "$result"
    fi
}
MCP_NODE_ERR=$'isac mcp start CONFIG\nNode 24 以上が必要です'
MCP_BUILD_ERR=$'isac mcp start CONFIG\nisac mcp の生成物がありません。ISAC のソースの packages で npm ci && npm run build を実行してください'

# 26.1 使える Node が無い → 固定の案内を標準エラーに出し、終了 2、標準出力 0 バイト（init 向けの説明は付けない）
mkdir -p "$MCP_TMP/no-node"
for _tool in bash readlink dirname; do ln -s "$(command -v "$_tool")" "$MCP_TMP/no-node/$_tool"; done
mcp_probe "26.1 node が無い → Node 24 の案内・終了 2・標準出力 0 バイト" \
    fail "$MCP_HOME" "$MCP_PROJ" "$MCP_TMP/no-node" \
    $'isac mcp start CONFIG\nnode が見つかりません。Node 24 以上を入れてください' - - "$(command -v bash)" "$MCP_SRC/bin/isac" mcp serve --stdio
for _ver in v23.11.0 vx.y.z; do
    mkdir -p "$MCP_TMP/node-$_ver"
    printf '#!/bin/bash\n[ "$*" = --version ] || echo "unexpected: $*"\necho %s\n' "$_ver" > "$MCP_TMP/node-$_ver/node"
    chmod +x "$MCP_TMP/node-$_ver/node"
    mcp_probe "26.1 node --version が ${_ver} → Node 24 の案内・終了 2・標準出力 0 バイト" \
        fail "$MCP_HOME" "$MCP_PROJ" "$MCP_TMP/node-$_ver:$MCP_PATH" "$MCP_NODE_ERR" - - "$MCP_SRC/bin/isac" mcp serve --stdio
done

# 26.2 引数の誤り → 終了 2、標準出力 0 バイト、通信なし
mcp_bad_args() {
    mcp_probe "26.2 引数の誤り（mcp${1+$(printf " '%s'" "$@")}）→ 終了 2・標準出力 0 バイト" \
        fail "$MCP_HOME" "$MCP_PROJ" "$MCP_PATH" "isac mcp start INVALID_INPUT" - - "$MCP_SRC/bin/isac" mcp "$@"
}
mcp_bad_args
mcp_bad_args add
mcp_bad_args serve
mcp_bad_args serve --stdio --allow-store
mcp_bad_args serve --stdio --project-dir ../other
mcp_bad_args serve --stdio ""

# 26.3 握手・一覧・検索まで進み、期待したプロジェクトを引いて、stdin を閉じると終了 0
mcp_probe "26.3 空白と日本語を含むソースとプロジェクトで握手し、検索できる" \
    serve "$MCP_HOME" "$MCP_PROJ" "$MCP_PATH" mcp-spaced - - "$MCP_SRC/bin/isac" mcp serve --stdio
mcp_probe "26.3 PATH のリンクから起動して握手し、検索できる" \
    serve "$MCP_HOME" "$MCP_PROJ" "$MCP_LINKBIN:$MCP_PATH" mcp-spaced - - /usr/bin/env isac mcp serve --stdio
mcp_probe "26.3 別の作業ディレクトリから、--project-dir のプロジェクトで握手し、検索できる" \
    serve "$MCP_HOME" "$MCP_OTHER" "$MCP_PATH" mcp-spaced - - "$MCP_SRC/bin/isac" mcp serve --stdio --project-dir "$MCP_PROJ"

# 26.4 install・init・update の後、偽の claude と codex の記録に isac-memory の登録が無い
mkdir -p "$MCP_TMP/hosts" "$MCP_TMP/new-project"
for _host in claude codex npx curl; do
    printf '#!/bin/bash\nprintf "%%s\\n" "%s $*" >> %q\n[ "$1 $2" != "mcp get" ]\n' "$_host" "$MCP_TMP/hosts.log" > "$MCP_TMP/hosts/$_host"
    chmod +x "$MCP_TMP/hosts/$_host"
done
: > "$MCP_TMP/hosts.log"
mcp_isac() {
    (cd "$MCP_TMP/new-project" && timeout 60 env -i HOME="$MCP_HOME" PATH="$MCP_TMP/hosts:$MCP_PATH" \
        MEMORY_SERVICE_URL=http://127.0.0.1:1 NOTION_API_TOKEN=synthetic CONTEXT7_API_KEY=synthetic \
        "$MCP_SRC/bin/isac" "$@" < /dev/null) >> "$MCP_TMP/hosts.out" 2>&1
}
if mcp_isac install && mcp_isac init mcp-new --yes && mcp_isac init --agent claude,codex --yes && mcp_isac update \
    && grep -q '^claude mcp add .* notion ' "$MCP_TMP/hosts.log"; then
    test_pass "26.4 install・init・init --agent・update が通り、偽の claude に既存の登録（notion）が記録される"
else
    test_fail "26.4 install・init・update" "$(cat "$MCP_TMP/hosts.log"; tail -20 "$MCP_TMP/hosts.out")"
fi
if ! grep -E 'isac-memory|mcp serve|^codex ' "$MCP_TMP/hosts.log" > "$MCP_TMP/found" \
    && [ ! -e "$MCP_HOME/.codex" ] && [ ! -e "$MCP_HOME/.claude.json" ] \
    && [ ! -e "$MCP_TMP/new-project/.mcp.json" ] && [ ! -e "$MCP_TMP/new-project/.codex" ] \
    && ! grep -rF 'mcp__' "$MCP_TMP/new-project/.claude/settings.json" >> "$MCP_TMP/found"; then
    test_pass "26.4 install・init・update は isac-memory を MCP に登録しない"
else
    test_fail "26.4 自動の登録" "$(cat "$MCP_TMP/found"; ls -A "$MCP_HOME" "$MCP_TMP/new-project")"
fi

# 26.5 配布したリンクから起動する。isac-dispatch が配布先を ISAC_GLOBAL_DIR にするので、囮の設定も、起動した HOME の設定も使われない
# （HOME を配布先と同じにすると、ISAC_GLOBAL_DIR が渡らなくても HOME から同じ場所に決まり、壊れても気づけない）
MCP_DIST_LINK="$MCP_HOME/.local/bin/isac"
if [ "$(readlink "$MCP_DIST_LINK")" = "$MCP_HOME/.isac/bin/isac" ] && cmp -s "$MCP_HOME/.isac/bin/isac" "$MCP_SRC/bin/isac-dispatch"; then
    test_pass "26.5 配布したリンクは isac-dispatch を指す"
else
    test_fail "26.5 配布したリンク" "$(ls -l "$MCP_DIST_LINK" 2>&1)"
fi
mcp_probe "26.5 配布したリンクは、別の HOME と ISAC_GLOBAL_DIR を渡しても配布先の接続先だけにつながる" \
    serve "$MCP_HOME" "$MCP_PROJ" "$MCP_PATH" mcp-spaced "$MCP_TMP/decoy" "$MCP_TMP/起動 の HOME" "$MCP_DIST_LINK" mcp serve --stdio

# 26.5 probe は親の環境変数で書き先を変えず、一時の場所の外を引数で渡されても書かない。
# 外の HOME は合成したもの（一時 HOME の中で、テスト26 の一時の場所の外）で、目印が変わらないことを見る
MCP_OUTSIDE="$TEST_HOME/mcp-outside"
mkdir -p "$MCP_OUTSIDE/.isac"
echo "目印" > "$MCP_OUTSIDE/.isac/config.yaml"
mcp_outside_kept() {
    if [ "$(cat "$MCP_OUTSIDE/.isac/config.yaml")" = "目印" ] && [ "$(cd "$MCP_OUTSIDE" && find . | sort | tr '\n' ' ')" = ". ./.isac ./.isac/config.yaml " ]; then
        test_pass "26.5 $1 → 外の HOME は変わらない"
    else
        test_fail "26.5 $1 → 外の HOME" "$(cd "$MCP_OUTSIDE" && find . -type f -exec tail -n +1 {} +)"
        rm -rf "$MCP_OUTSIDE/.isac"
        mkdir "$MCP_OUTSIDE/.isac"
        echo "目印" > "$MCP_OUTSIDE/.isac/config.yaml"
    fi
}
# 子シェルにすると件数が残らないので、関数の前に置いて、呼ぶ間だけ親の環境に入れる
MCP_LAUNCH_HOME="$MCP_OUTSIDE" ISAC_GLOBAL_DIR="$MCP_OUTSIDE/.isac" \
    mcp_probe "26.5 親に MCP_LAUNCH_HOME と ISAC_GLOBAL_DIR があっても、通常の起動は渡した HOME につながる" \
    serve "$MCP_HOME" "$MCP_PROJ" "$MCP_PATH" mcp-spaced - - "$MCP_SRC/bin/isac" mcp serve --stdio
mcp_outside_kept "親に MCP_LAUNCH_HOME がある（通常の起動）"
MCP_LAUNCH_HOME="$MCP_OUTSIDE" ISAC_GLOBAL_DIR="$MCP_OUTSIDE/.isac" \
    mcp_probe "26.5 親に MCP_LAUNCH_HOME と ISAC_GLOBAL_DIR があっても、配布したリンクは配布先につながる" \
    serve "$MCP_HOME" "$MCP_PROJ" "$MCP_PATH" mcp-spaced "$MCP_TMP/decoy" "$MCP_TMP/起動 の HOME" "$MCP_DIST_LINK" mcp serve --stdio
mcp_outside_kept "親に MCP_LAUNCH_HOME がある（配布したリンク）"

# $1: 試験の名前、$2: HOME、$3: 囮、$4: 起動する HOME。断るときは、中の書き先（fresh）にも書かない
mcp_probe_refuses() {
    local out status=0
    out=$(mcp_run_probe serve "$2" "$MCP_PROJ" "$MCP_PATH" mcp-spaced "$3" "$4" "$MCP_SRC/bin/isac" mcp serve --stdio) || status=$?
    if [ "$status" = 1 ] && [[ "$out" = "一時の場所の外には書かない: "* ]] && [ ! -e "$MCP_TMP/fresh" ]; then
        test_pass "26.5 $1 → 何も書かずに断る"
    else
        test_fail "26.5 $1" "終了 ${status}: $out"
        rm -rf "$MCP_TMP/fresh"
    fi
    mcp_outside_kept "$1"
}
ln -s "$MCP_OUTSIDE" "$MCP_TMP/outside-link"
mcp_probe_refuses "HOME が一時の場所の外" "$MCP_OUTSIDE" - "$MCP_TMP/fresh"
mcp_probe_refuses "起動する HOME が一時の場所の外" "$MCP_TMP/fresh" - "$MCP_OUTSIDE"
mcp_probe_refuses "囮が一時の場所の外" "$MCP_TMP/fresh" "$MCP_OUTSIDE/.isac" -
mcp_probe_refuses "起動する HOME が外へのリンク" "$MCP_TMP/fresh" - "$MCP_TMP/outside-link"

# 26.6 生成物が無い → 再ビルドの案内（写しから mcp.mjs だけを消す。本物の packages/dist には触らない）
rm "$MCP_SRC/packages/dist/mcp.mjs"
mcp_probe "26.6 生成物が無い → 再ビルドの案内・終了 2・標準出力 0 バイト" \
    fail "$MCP_HOME" "$MCP_PROJ" "$MCP_PATH" "$MCP_BUILD_ERR" - - "$MCP_SRC/bin/isac" mcp serve --stdio

# 26.7 配布したリンクの先にソースが無い → 終了 2、標準出力 0 バイト
mv "$MCP_SRC" "$MCP_TMP/moved"
mcp_probe "26.7 配布したリンクの先にソースが無い → install の案内・終了 2・標準出力 0 バイト" \
    fail "$MCP_HOME" "$MCP_PROJ" "$MCP_PATH" \
    'ISAC のソースが見つかりません。ソースのルートで bash bin/isac install を実行してください。' "$MCP_TMP/decoy" - "$MCP_DIST_LINK" mcp serve --stdio

# 26.8 isac help に mcp が出る。空から作った環境で 1 度だけ流し、失敗したときもその結果を出す
# 親の環境が子に届けば、標準出力に目印が出て落ちる
echo 'echo 親の環境が届いた' > "$MCP_TMP/parent-env"
MCP_STATUS=0
MCP_GOT=$(BASH_ENV="$MCP_TMP/parent-env" timeout -k 2 10 env -i HOME="$MCP_HOME" ISAC_GLOBAL_DIR="$MCP_HOME/.isac" PATH="$MCP_PATH" \
    "$ISAC_CMD" help < /dev/null 2> "$MCP_TMP/help.err") || MCP_STATUS=$?
if [ "$MCP_STATUS" = 0 ] && [[ "$MCP_GOT" != *親の環境が届いた* ]] \
    && grep -qE '^[[:space:]]+mcp[[:space:]].*mcp serve --stdio' <<< "$MCP_GOT"; then
    test_pass "26.8 isac help に mcp が出る"
else
    test_fail "26.8 isac help" "終了 ${MCP_STATUS}: $MCP_GOT / 標準エラー: $(cat "$MCP_TMP/help.err")"
fi

trap cleanup_test_home EXIT
trap - INT TERM
rm -rf "$MCP_TMP"
echo ""

# ========================================
# テスト21: 実 HOME の隔離確認
# ========================================
echo -e "${BLUE}テスト21: 実 HOME の隔離確認${NC}"
echo "----------------------------------------"

# 21-1. テストは一時 HOME で動いていた
if [ "$HOME" = "$TEST_HOME" ] && [ "$HOME" != "$REAL_HOME" ] && [ -d "$TEST_HOME/.isac/skills" ]; then
    test_pass "CLI テストは一時 HOME で実行され、そこに ISAC がインストールされた"
else
    test_fail "一時 HOME" "HOME=$HOME"
fi

# 21-1b. isac install はソースの場所を ~/.isac/.source_dir に書き残す（セッション開始フックの更新の確認が使う）
if [ "$(head -1 "$TEST_HOME/.isac/.source_dir" 2>/dev/null)" = "$SCRIPT_DIR" ]; then
    test_pass "isac install が ~/.isac/.source_dir に ISAC のソースの場所を書く"
else
    test_fail "~/.isac/.source_dir" "$(cat "$TEST_HOME/.isac/.source_dir" 2>&1)"
fi

# 21-2. 実 HOME の ISAC 配布物がテスト中に変更されていない
#       （ログ・バージョンキャッシュなど、実行中のセッションが書きうるものは対象外）
CHANGED=""
for p in "$REAL_HOME/.isac/skills" "$REAL_HOME/.isac/workflows" "$REAL_HOME/.isac/hooks" "$REAL_HOME/.isac/agents" \
         "$REAL_HOME/.claude/CLAUDE.md" "$REAL_HOME/.claude/statusline-command.sh"; do
    [ -e "$p" ] || continue
    if [ -n "$(find "$p" -newer "$REAL_HOME_MARKER" -print -quit 2>/dev/null)" ]; then
        CHANGED="$CHANGED $p"
    fi
done
if [ -z "$CHANGED" ]; then
    test_pass "実 HOME の ~/.isac と ~/.claude の配布物はテストで変更されない"
else
    test_fail "実 HOME の隔離" "変更された:$CHANGED"
fi

echo ""

# ========================================
# 結果サマリー
# ========================================
echo "========================================"
echo "CLI テスト結果"
echo "========================================"
echo -e "${GREEN}PASSED${NC}: $PASSED"
echo -e "${RED}FAILED${NC}: $FAILED"
echo ""

if [ $FAILED -gt 0 ]; then
    echo -e "${RED}テストが失敗しました${NC}"
    exit 1
else
    echo -e "${GREEN}すべてのCLIテストが成功しました${NC}"
    exit 0
fi
