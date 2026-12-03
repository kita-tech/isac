#!/bin/bash
# ISAC テストランナー
#
# すべてのテストを実行
#
# 実行方法:
#   cd /path/to/isac
#   bash tests/run_all_tests.sh
#
# オプション:
#   --api-only      APIテストのみ実行
#   --hooks-only    Hookテストのみ実行
#   --integration   統合テストのみ実行
#   --quick         Hookテストと統合テストのみ（pytest不要）
#   --ts-only       Memory Service（TypeScript 版）のテストのみ（Docker 必要）
#   --coverage      カバレッジ計測を有効化（HTMLレポート生成）

set -e

# カラー出力
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"

# オプション解析
RUN_API=true
RUN_HOOKS=true
RUN_INTEGRATION=true
RUN_TODO=true
RUN_CLI=true
RUN_WORKFLOWS=true
RUN_COVERAGE=false
RUN_TS=false

for arg in "$@"; do
    case $arg in
        --api-only)
            RUN_HOOKS=false
            RUN_INTEGRATION=false
            RUN_TODO=false
            RUN_CLI=false
            RUN_WORKFLOWS=false
            ;;
        --hooks-only)
            RUN_API=false
            RUN_INTEGRATION=false
            RUN_TODO=false
            RUN_CLI=false
            RUN_WORKFLOWS=false
            ;;
        --integration)
            RUN_API=false
            RUN_HOOKS=false
            RUN_TODO=false
            RUN_CLI=false
            RUN_WORKFLOWS=false
            ;;
        --todo-only)
            RUN_API=false
            RUN_HOOKS=false
            RUN_INTEGRATION=false
            RUN_CLI=false
            RUN_WORKFLOWS=false
            ;;
        --cli-only)
            RUN_API=false
            RUN_HOOKS=false
            RUN_INTEGRATION=false
            RUN_TODO=false
            RUN_WORKFLOWS=false
            ;;
        --workflows-only)
            RUN_API=false
            RUN_HOOKS=false
            RUN_INTEGRATION=false
            RUN_TODO=false
            RUN_CLI=false
            ;;
        --quick)
            RUN_API=false
            ;;
        --ts-only)
            # TypeScript 版のテストだけ（Python 版のテスト用サービスは、突き合わせの相手として起動する）
            RUN_API=false
            RUN_TS=true
            RUN_HOOKS=false
            RUN_INTEGRATION=false
            RUN_TODO=false
            RUN_CLI=false
            RUN_WORKFLOWS=false
            ;;
        --coverage)
            RUN_COVERAGE=true
            ;;
        --help)
            echo "Usage: $0 [OPTIONS]"
            echo ""
            echo "Options:"
            echo "  --api-only      APIテストのみ実行 (pytest必要)"
            echo "  --hooks-only    Hookテストのみ実行"
            echo "  --integration   統合テストのみ実行"
            echo "  --todo-only     Todoテストのみ実行"
            echo "  --cli-only      CLIテストのみ実行"
            echo "  --workflows-only Workflowテストのみ実行 (node必要。無ければスキップ)"
            echo "  --ts-only       Memory Service（TypeScript 版）のテストのみ (Docker 必要。突き合わせは pytest 必要)"
            echo "  --quick         Hookテストと統合テストとTodoテストとCLIテストとWorkflowテストのみ (pytest不要)"
            echo "  --coverage      カバレッジ計測を有効化 (HTMLレポート生成)"
            echo ""
            exit 0
            ;;
    esac
done

# Workflow テストを1回走らせて結果を RESULTS に積む（node が無ければ SKIPPED。PASSED と表示しない）
run_workflow_tests() {
    echo "========================================"
    echo -e "${BLUE}Workflowテスト${NC}"
    echo "========================================"
    echo ""
    local rc=0
    bash "$SCRIPT_DIR/test_workflows.sh" || rc=$?
    if [ "$rc" -eq 0 ]; then
        RESULTS+=("Workflow Tests: ${GREEN}PASSED${NC}")
    elif [ "$rc" -eq 77 ]; then
        RESULTS+=("Workflow Tests: ${YELLOW}SKIPPED (node が無い)${NC}")
    else
        RESULTS+=("Workflow Tests: ${RED}FAILED${NC}")
        EXIT_CODE=1
    fi
    echo ""
}

# Workflow テストだけを走らせる場合は Memory Service（Docker）が要らないので、起動せずに実行して終わる
if [ "$RUN_WORKFLOWS" = true ] && [ "$RUN_API" = false ] && [ "$RUN_HOOKS" = false ] && \
   [ "$RUN_INTEGRATION" = false ] && [ "$RUN_TODO" = false ] && [ "$RUN_CLI" = false ]; then
    RESULTS=()
    EXIT_CODE=0
    run_workflow_tests
    for result in "${RESULTS[@]}"; do
        echo -e "  $result"
    done
    exit $EXIT_CODE
fi

echo "========================================"
echo -e "${BLUE}ISAC テストスイート${NC}"
echo "========================================"
echo ""

# 前提条件チェック
echo -e "${YELLOW}前提条件チェック...${NC}"

# テスト用ポート（通常運用の 8100 と分離）
TEST_PORT=8200
TEST_PROJECT_NAME="isac-memory-test"
MEMORY_URL="http://localhost:${TEST_PORT}"
export MEMORY_SERVICE_URL="$MEMORY_URL"
export ISAC_TEST_URL="$MEMORY_URL"
# 認証あり（REQUIRE_AUTH=true）のテスト用サービス。権限のテスト（tests/test_permission.py）だけが使う
TEST_AUTH_PORT=8201
MEMORY_AUTH_URL="http://localhost:${TEST_AUTH_PORT}"

# 前回のテストコンテナが残っている場合はクリーンアップ
if docker compose -p "$TEST_PROJECT_NAME" -f "$PROJECT_DIR/memory-service/docker-compose.test.yml" ps -q 2>/dev/null | grep -q .; then
    echo -e "${YELLOW}前回のテスト用コンテナを削除中...${NC}"
    docker compose -p "$TEST_PROJECT_NAME" -f "$PROJECT_DIR/memory-service/docker-compose.test.yml" down -v 2>/dev/null
fi

# テスト用コンテナの起動（-p でプロジェクト名を分離し、通常運用コンテナに影響しない）
echo -e "${YELLOW}テスト用 Memory Service コンテナを起動中 (ポート: ${TEST_PORT})...${NC}"

# base image を事前 pull（ビルダー非依存の堅牢化）。
# BuildKit は base image が未キャッシュのとき "load metadata" ステップで、
# docker CLI/engine の世代差がある環境でハングすることがある。先にキャッシュを
# 満たしておくことで回避する（DOCKER_BUILDKIT=0 は compose v2 で確実に効かないため
# ビルダー非依存の pull を採用）。pull 失敗時はビルドに委ねる。
grep -E '^FROM ' "$PROJECT_DIR/memory-service/Dockerfile" | awk '{print $2}' | while read -r base_image; do
    [ -z "$base_image" ] && continue
    echo -e "  Base image を事前取得中: ${base_image}"
    docker pull "$base_image" >/dev/null 2>&1 || echo -e "${YELLOW}  (事前 pull 失敗/スキップ。ビルド時に取得を試みます)${NC}"
done

# 認証ありのサービス（8201）は権限テストだけが使うので、API テストを流すときだけ起動する
TEST_SERVICES="memory-test"
if [ "$RUN_API" = true ]; then
    TEST_SERVICES="memory-test memory-test-auth"
fi
# shellcheck disable=SC2086  # サービス名を単語に分けて渡す
docker compose -p "$TEST_PROJECT_NAME" -f "$PROJECT_DIR/memory-service/docker-compose.test.yml" up -d --build $TEST_SERVICES 2>&1 | while read -r line; do
    echo "  $line"
done

# テスト終了時にコンテナを停止・削除（Ctrl+C 含む）
cleanup_containers() {
    echo ""
    echo -e "${YELLOW}テスト用コンテナを停止・削除中...${NC}"
    docker compose -p "$TEST_PROJECT_NAME" -f "$PROJECT_DIR/memory-service/docker-compose.test.yml" down -v 2>/dev/null
    echo -e "${GREEN}✓ クリーンアップ完了${NC}"
}
trap cleanup_containers EXIT

# ヘルスチェック待機（最大30秒）
echo -e "${YELLOW}ヘルスチェック待機中...${NC}"
MAX_WAIT=30
WAITED=0
while ! curl -s --connect-timeout 2 "$MEMORY_URL/health" > /dev/null 2>&1; do
    if [ $WAITED -ge $MAX_WAIT ]; then
        echo -e "${RED}ERROR: Memory Service が ${MAX_WAIT}秒以内に起動しませんでした${NC}"
        echo ""
        echo "ログを確認してください:"
        echo "  docker compose -p $TEST_PROJECT_NAME -f $PROJECT_DIR/memory-service/docker-compose.test.yml logs"
        echo ""
        exit 1
    fi
    sleep 1
    WAITED=$((WAITED + 1))
done
echo -e "${GREEN}✓ Memory Service: OK (ポート: ${TEST_PORT})${NC}"
if [ "$RUN_API" = true ]; then
    # 応答の中身（auth_required が true）まで見る。8201 で別のプロセスが応答していても、起動したと見なさないため
    WAITED=0
    while ! curl -sf --connect-timeout 2 "$MEMORY_AUTH_URL/health" 2>/dev/null | grep -q '"auth_required":[[:space:]]*true'; do
        if [ $WAITED -ge $MAX_WAIT ]; then
            echo -e "${RED}ERROR: 認証ありの Memory Service が ${MAX_WAIT}秒以内に起動しませんでした（ポート ${TEST_AUTH_PORT} を他のプロセスが使っていないか確認）${NC}"
            echo ""
            echo "ログを確認してください:"
            echo "  docker compose -p $TEST_PROJECT_NAME -f $PROJECT_DIR/memory-service/docker-compose.test.yml logs memory-test-auth"
            echo ""
            exit 1
        fi
        sleep 1
        WAITED=$((WAITED + 1))
    done
    echo -e "${GREEN}✓ Memory Service（認証あり）: OK (ポート: ${TEST_AUTH_PORT})${NC}"
fi

# jqの確認
if ! command -v jq &> /dev/null; then
    echo -e "${RED}ERROR: jq がインストールされていません${NC}"
    echo "  brew install jq  または  apt-get install jq"
    exit 1
fi
echo -e "${GREEN}✓ jq: OK${NC}"

# pytestの確認（APIテスト用）
if [ "$RUN_API" = true ]; then
    if ! command -v pytest &> /dev/null; then
        echo -e "${YELLOW}⚠ pytest がインストールされていません${NC}"
        echo "  pip install pytest requests"
        echo "  APIテストをスキップします"
        RUN_API=false
        API_SKIPPED=true
        RUN_TS=true  # TypeScript 版の単体テストは pytest が無くても流せる
    else
        echo -e "${GREEN}✓ pytest: OK${NC}"
    fi
fi

echo ""

# 結果を格納
RESULTS=()
EXIT_CODE=0
# pytest が無くて飛ばしたときは、結果の一覧に SKIPPED と出す（出さないと「すべて成功」の表示だけが残り、API テストを流していないことに気づけない）
if [ "${API_SKIPPED:-false}" = true ]; then
    RESULTS+=("API Tests: ${YELLOW}SKIPPED (pytest が無い)${NC}")
    RESULTS+=("Permission Tests: ${YELLOW}SKIPPED (pytest が無い)${NC}")
fi

# ========================================
# APIテスト（pytest）
# ========================================
if [ "$RUN_API" = true ]; then
    echo "========================================"
    echo -e "${BLUE}1. Memory Service APIテスト${NC}"
    echo "========================================"
    echo ""

    cd "$PROJECT_DIR"

    # カバレッジオプションの構築
    PYTEST_OPTS="-v --tb=short"
    if [ "$RUN_COVERAGE" = true ]; then
        PYTEST_OPTS="$PYTEST_OPTS --cov=memory-service --cov-report=term-missing --cov-report=html"
        echo -e "${YELLOW}カバレッジ計測を有効化${NC}"
    fi

    if pytest tests/test_memory_service.py tests/test_text_match.py tests/test_migrations.py tests/test_auto_summary_worker.py tests/test_memory_backup.py tests/test_eval_context.py tests/test_retag_memories.py tests/test_golden_fixtures.py $PYTEST_OPTS; then
        RESULTS+=("API Tests: ${GREEN}PASSED${NC}")
        if [ "$RUN_COVERAGE" = true ]; then
            echo ""
            echo -e "${GREEN}カバレッジレポート生成完了: htmlcov/index.html${NC}"
        fi
    else
        RESULTS+=("API Tests: ${RED}FAILED${NC}")
        EXIT_CODE=1
    fi
    echo ""
fi

# ========================================
# 権限テスト（認証ありのサービスに向ける）
# ========================================
if [ "$RUN_API" = true ]; then
    echo "========================================"
    echo -e "${BLUE}1b. 権限テスト（認証あり）${NC}"
    echo "========================================"
    echo ""

    cd "$PROJECT_DIR"
    if ISAC_TEST_URL="$MEMORY_AUTH_URL" pytest tests/test_permission.py -v --tb=short; then
        RESULTS+=("Permission Tests: ${GREEN}PASSED${NC}")
    else
        RESULTS+=("Permission Tests: ${RED}FAILED${NC}")
        EXIT_CODE=1
    fi
    echo ""
fi

# ========================================
# TypeScript 版（書き直しの間、Python 版と並べて確かめる。docs/DESIGN_memory_service_ts.md）
# ========================================
if [ "$RUN_API" = true ] || [ "$RUN_TS" = true ]; then
    echo "========================================"
    echo -e "${BLUE}1c. Memory Service（TypeScript 版）${NC}"
    echo "========================================"
    echo ""

    TS_STATUS=0
    bash "$SCRIPT_DIR/test_ts_service.sh" || TS_STATUS=$?
    if [ "$TS_STATUS" -eq 0 ]; then
        RESULTS+=("TypeScript Service Tests: ${GREEN}PASSED${NC}")
    elif [ "$TS_STATUS" -eq 77 ]; then
        # 単体テストは通ったが、突き合わせを流せなかった（pytest が無い等）。PASSED と表示しない
        RESULTS+=("TypeScript Service Tests: ${YELLOW}SKIPPED (一部。上の出力を参照)${NC}")
    else
        RESULTS+=("TypeScript Service Tests: ${RED}FAILED${NC}")
        EXIT_CODE=1
    fi
    echo ""
fi

# ========================================
# Hookテスト
# ========================================
if [ "$RUN_HOOKS" = true ]; then
    echo "========================================"
    echo -e "${BLUE}2. Hookテスト${NC}"
    echo "========================================"
    echo ""

    if bash "$SCRIPT_DIR/test_hooks.sh"; then
        RESULTS+=("Hook Tests: ${GREEN}PASSED${NC}")
    else
        RESULTS+=("Hook Tests: ${RED}FAILED${NC}")
        EXIT_CODE=1
    fi
    echo ""
fi

# ========================================
# 統合テスト
# ========================================
if [ "$RUN_INTEGRATION" = true ]; then
    echo "========================================"
    echo -e "${BLUE}3. 統合テスト${NC}"
    echo "========================================"
    echo ""

    if bash "$SCRIPT_DIR/test_integration.sh"; then
        RESULTS+=("Integration Tests: ${GREEN}PASSED${NC}")
    else
        RESULTS+=("Integration Tests: ${RED}FAILED${NC}")
        EXIT_CODE=1
    fi
    echo ""
fi

# ========================================
# Todoテスト
# ========================================
if [ "$RUN_TODO" = true ]; then
    echo "========================================"
    echo -e "${BLUE}4. Todoテスト${NC}"
    echo "========================================"
    echo ""

    if bash "$SCRIPT_DIR/test_todo.sh"; then
        RESULTS+=("Todo Tests: ${GREEN}PASSED${NC}")
    else
        RESULTS+=("Todo Tests: ${RED}FAILED${NC}")
        EXIT_CODE=1
    fi
    echo ""
fi

# ========================================
# CLIテスト
# ========================================
if [ "$RUN_CLI" = true ]; then
    echo "========================================"
    echo -e "${BLUE}5. CLIテスト${NC}"
    echo "========================================"
    echo ""

    if bash "$SCRIPT_DIR/test_cli.sh"; then
        RESULTS+=("CLI Tests: ${GREEN}PASSED${NC}")
    else
        RESULTS+=("CLI Tests: ${RED}FAILED${NC}")
        EXIT_CODE=1
    fi
    echo ""
fi

# ========================================
# Workflowテスト（スタブ実走・LLM不要）
# ========================================
if [ "$RUN_WORKFLOWS" = true ]; then
    run_workflow_tests
fi

# ========================================
# 最終結果
# ========================================
echo "========================================"
echo -e "${BLUE}テスト結果サマリー${NC}"
echo "========================================"
for result in "${RESULTS[@]}"; do
    echo -e "  $result"
done
echo ""

if [ $EXIT_CODE -eq 0 ]; then
    echo -e "${GREEN}========================================${NC}"
    echo -e "${GREEN}すべてのテストが成功しました！${NC}"
    echo -e "${GREEN}========================================${NC}"
else
    echo -e "${RED}========================================${NC}"
    echo -e "${RED}一部のテストが失敗しました${NC}"
    echo -e "${RED}========================================${NC}"
fi

exit $EXIT_CODE
