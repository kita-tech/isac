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
#   --api-only      APIテスト・権限テストと、単体・Cloudflare 版・管理画面のテスト（Hook・統合・Todo・CLI・Workflow 以外）
#   --hooks-only    Hookテストのみ実行
#   --integration   統合テストのみ実行
#   --quick         Hookテストと統合テストのみ（pytest不要）
#   --unit-only     Memory Service の単体テストのみ（Docker 必要）
#   --worker-only   Cloudflare 版（workerd + D1）に向けた API テスト・権限テストのみ（Docker と pytest 必要）
#   --web-only      管理画面（web/）の単体テストと通しのテスト（Playwright）のみ（Docker と node 必要）
#   --pytest-only   API テストと権限テスト（pytest）のみ（--api-only は単体・Cloudflare 版・管理画面も流す。CI でジョブを分けるときに使う）
#   --strict        SKIPPED（道具が無くて流せなかったテスト）が 1 つでもあれば失敗にする（CI で使う）
#   --coverage      Memory Service のカバレッジを出す（HTTP ごしのテストと単体テストの合算。--unit-only と一緒なら単体テストだけ）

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
RUN_UNIT=false
UNIT_ONLY=false
WORKER_ONLY=false
WEB_ONLY=false
PYTEST_ONLY=false
STRICT=false

for arg in "$@"; do
    case $arg in
        --api-only)
            RUN_HOOKS=false
            RUN_INTEGRATION=false
            RUN_TODO=false
            RUN_CLI=false
            RUN_WORKFLOWS=false
            ;;
        --pytest-only)
            # API テストと権限テストだけ（単体・Cloudflare 版・管理画面は、それぞれの --*-only で流す）
            PYTEST_ONLY=true
            RUN_HOOKS=false
            RUN_INTEGRATION=false
            RUN_TODO=false
            RUN_CLI=false
            RUN_WORKFLOWS=false
            ;;
        --strict)
            STRICT=true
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
        --unit-only)
            # Memory Service の単体テストだけ（テスト用のサービスも jq も要らないので、引数を読み終えたら流して終わる）
            UNIT_ONLY=true
            RUN_API=false
            RUN_UNIT=true
            RUN_HOOKS=false
            RUN_INTEGRATION=false
            RUN_TODO=false
            RUN_CLI=false
            RUN_WORKFLOWS=false
            ;;
        --worker-only)
            # Cloudflare 版（workerd + D1）に向けたテストだけ（自分でサービスを起動するので、引数を読み終えたら流して終わる）
            WORKER_ONLY=true
            ;;
        --web-only)
            # 管理画面（web/）のテストだけ（自分で Memory Service と管理画面を起動するので、引数を読み終えたら流して終わる）
            WEB_ONLY=true
            ;;
        --coverage)
            RUN_COVERAGE=true
            ;;
        --help)
            echo "Usage: $0 [OPTIONS]"
            echo ""
            echo "Options:"
            echo "  --api-only      APIテスト・権限テストと、単体・Cloudflare 版・管理画面のテスト (pytest必要。pytest だけなら --pytest-only)"
            echo "  --hooks-only    Hookテストのみ実行"
            echo "  --integration   統合テストのみ実行"
            echo "  --todo-only     Todoテストのみ実行"
            echo "  --cli-only      CLIテストのみ実行"
            echo "  --workflows-only Workflowテストのみ実行 (node必要。無ければスキップ)"
            echo "  --unit-only     Memory Service の単体テストのみ (Docker 必要)"
            echo "  --worker-only   Cloudflare 版 (workerd + D1) に向けた API テスト・権限テストのみ (Docker と pytest 必要)"
            echo "  --web-only      管理画面 (web/) の単体テストと通しのテスト (Playwright) のみ (Docker と node 必要)"
            echo "  --quick         Hookテストと統合テストとTodoテストとCLIテストとWorkflowテストのみ (pytest不要)"
            echo "  --pytest-only   API テストと権限テスト (pytest) のみ (--api-only と違い、単体・Cloudflare 版・管理画面は流さない)"
            echo "  --strict        SKIPPED (道具が無くて流せなかったテスト) が 1 つでもあれば失敗にする (CI 用)"
            echo "  --coverage      Memory Service のカバレッジを出す (HTTP ごしのテスト + 単体テスト。--unit-only と一緒なら単体テストだけ)"
            echo ""
            exit 0
            ;;
    esac
done

if [ "$UNIT_ONLY" = true ]; then
    UNIT_ARGS=()
    [ "$RUN_COVERAGE" = true ] && UNIT_ARGS+=("--coverage")
    UNIT_STATUS=0
    bash "$SCRIPT_DIR/test_service_unit.sh" "${UNIT_ARGS[@]}" || UNIT_STATUS=$?
    # 77 = docker が無くて流せなかった（成功として扱わない）
    exit "$UNIT_STATUS"
fi

if [ "$WORKER_ONLY" = true ]; then
    WORKER_STATUS=0
    bash "$SCRIPT_DIR/test_service_worker.sh" || WORKER_STATUS=$?
    # 77 = docker・pytest・jq のどれかが無くて流せなかった（成功として扱わない）
    exit "$WORKER_STATUS"
fi

if [ "$WEB_ONLY" = true ]; then
    WEB_STATUS=0
    bash "$SCRIPT_DIR/test_web.sh" || WEB_STATUS=$?
    # 77 = docker か node が無くて流せなかった（成功として扱わない）
    exit "$WEB_STATUS"
fi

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

# packages/（isac memory・isac init の実体）をビルドする。往復の試験が packages/dist/cli.mjs を使うので、
# --pytest-only だけを流す CI のジョブ（クリーンなチェックアウト）でも、ここで作る。
# Node 24 以上が無ければ失敗（SKIP にしない）。同じ実行の中では 1 回だけ流す。
PACKAGES_BUILT=false
ensure_packages_built() {
    [ "$PACKAGES_BUILT" = true ] && return 0
    local ver major
    ver=$(node -p 'process.versions.node' 2>/dev/null || true)
    major="${ver%%.*}"
    if ! [[ "$major" =~ ^[0-9]+$ ]] || [ "$major" -lt 24 ]; then
        echo -e "${RED}✗ Node 24 以上が要ります（node=${ver:-見つからない}）${NC}"
        return 1
    fi
    if (cd "$PROJECT_DIR/packages" && npm ci && npm run build); then
        PACKAGES_BUILT=true
        return 0
    fi
    echo -e "${RED}✗ packages のビルドに失敗しました${NC}"
    return 1
}

# --strict のとき、SKIPPED が 1 つでもあれば失敗にする（流していないテストを成功に見せない）
apply_strict() {
    if [ "$STRICT" = true ]; then
        local r
        for r in "${RESULTS[@]}"; do
            if [[ "$r" == *SKIPPED* ]]; then
                echo -e "${RED}--strict: 流せなかったテストがあるので失敗にします${NC}"
                EXIT_CODE=1
                return
            fi
        done
    fi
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
    apply_strict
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
# 送信役の試験専用のサービス（認証あり。tests/test_agent_drain.py だけが使う）。Node の版を固定する
# （動くタグ node:24-bookworm-slim のままだと、指定の版と食い違ったときに試験の前提が変わるため）。
# 版を変えるときは、その版で利用報告の POST が 1 件通ることを先に確かめる
DRAIN_SERVICE_NODE="24.24.0"
TEST_DRAIN_PORT=8202
MEMORY_DRAIN_URL="http://localhost:${TEST_DRAIN_PORT}"

# --coverage で API テストも流すときは、テスト用のサービスをカバレッジの生データを書く設定で起動する
# （memory-service/docker-compose.coverage.yml を重ねる。集計は最後に tests/test_service_coverage.sh が行う）
COVERAGE_VOLUME="isac-memory-test-coverage"
COMPOSE=(docker compose -p "$TEST_PROJECT_NAME" -f "$PROJECT_DIR/memory-service/docker-compose.test.yml")
COVERAGE_HTTP=false
if [ "$RUN_COVERAGE" = true ] && [ "$RUN_API" = true ]; then
    COVERAGE_HTTP=true
    COMPOSE+=(-f "$PROJECT_DIR/memory-service/docker-compose.coverage.yml")
fi
# 案内に出す compose のコマンド（送信役の設定は、環境変数と一時ファイルが要るので含めない）
COMPOSE_HINT="${COMPOSE[*]}"

# 送信役のサービスは、製品の Dockerfile の FROM の版だけを置き換えた写しで作る（API テストを流すときだけ）。
# 写し（一時ディレクトリ）は検査と事前の pull に使い、compose には中身を dockerfile_inline で渡す。
# プロジェクトの外のファイルを Dockerfile に指定すると、Buildx Bake が読み取りの権限（fs.read）が無いとして拒否するため
# 置き換えの対象の行か、固定できた行が FROM の行数と違えば、固定が黙って外れないように、起動せずに失敗にする
DRAIN_WORK_DIR=""
remove_drain_work_dir() {
    [ -z "$DRAIN_WORK_DIR" ] || rm -rf "$DRAIN_WORK_DIR"
}
if [ "$RUN_API" = true ]; then
    DRAIN_WORK_DIR=$(mktemp -d)
    trap remove_drain_work_dir EXIT
    DRAIN_DOCKERFILE="$DRAIN_WORK_DIR/Dockerfile"
    PRODUCT_DOCKERFILE="$PROJECT_DIR/memory-service/Dockerfile"
    sed -E "s/^FROM node:24-bookworm-slim( |\$)/FROM node:${DRAIN_SERVICE_NODE}-bookworm-slim\1/" \
        "$PRODUCT_DOCKERFILE" > "$DRAIN_DOCKERFILE"
    FROM_COUNT=$(grep -ciE '^[[:space:]]*FROM[[:space:]]' "$PRODUCT_DOCKERFILE" || true)
    # 対象は元の Dockerfile で数える（sed と同じ式）。写しだけを見ると、元から似たタグの行を「置き換わった」と数える
    TARGET_COUNT=$(grep -cE '^FROM node:24-bookworm-slim( |$)' "$PRODUCT_DOCKERFILE" || true)
    # 写しのタグは、正規表現ではなく文字列で比べる（版の「.」が任意の 1 文字にならないように）
    PINNED_COUNT=$(awk -v image="node:${DRAIN_SERVICE_NODE}-bookworm-slim" \
        '$1 == "FROM" && $2 == image { n++ } END { print n + 0 }' "$DRAIN_DOCKERFILE")
    if [ "$FROM_COUNT" -eq 0 ] || [ "$TARGET_COUNT" -ne "$FROM_COUNT" ] || [ "$PINNED_COUNT" -ne "$FROM_COUNT" ]; then
        echo -e "${RED}ERROR: memory-service/Dockerfile の FROM を Node ${DRAIN_SERVICE_NODE} に固定できません（FROM ${FROM_COUNT} 行、置き換えの対象 ${TARGET_COUNT} 行、固定できた ${PINNED_COUNT} 行）${NC}"
        exit 1
    fi
    ISAC_TEST_DRAIN_DOCKERFILE_INLINE=$(cat "$DRAIN_DOCKERFILE")
    export ISAC_TEST_DRAIN_DOCKERFILE_INLINE
    COMPOSE+=(-f "$PROJECT_DIR/tests/docker-compose.agent-drain.yml")
fi

# 前回のテストコンテナが残っている場合はクリーンアップ
if "${COMPOSE[@]}" ps -q 2>/dev/null | grep -q .; then
    echo -e "${YELLOW}前回のテスト用コンテナを削除中...${NC}"
    "${COMPOSE[@]}" down -v 2>/dev/null
fi
# 前回の生データが残っていると今回の分に混ざるので、ボリュームごと消す。止まったコンテナ（上の ps -q には出ない）が
# ボリュームを使っていると消せないので、先に必ず down する。それでも残っていたら、混ざった数を出さないように止める
if [ "$COVERAGE_HTTP" = true ]; then
    "${COMPOSE[@]}" down -v > /dev/null 2>&1 || true
    docker volume rm -f "$COVERAGE_VOLUME" > /dev/null 2>&1 || true
    if docker volume inspect "$COVERAGE_VOLUME" > /dev/null 2>&1; then
        echo -e "${RED}ERROR: 前回のカバレッジの生データ（ボリューム ${COVERAGE_VOLUME}）を消せませんでした${NC}"
        echo "  使っているコンテナを確認してください: docker ps -a --filter volume=${COVERAGE_VOLUME}"
        exit 1
    fi
fi

# テスト用コンテナの起動（-p でプロジェクト名を分離し、通常運用コンテナに影響しない）
echo -e "${YELLOW}テスト用 Memory Service コンテナを起動中 (ポート: ${TEST_PORT})...${NC}"

# base image を事前 pull（ビルダー非依存の堅牢化）。
# BuildKit は base image が未キャッシュのとき "load metadata" ステップで、
# docker CLI/engine の世代差がある環境でハングすることがある。先にキャッシュを
# 満たしておくことで回避する（DOCKER_BUILDKIT=0 は compose v2 で確実に効かないため
# ビルダー非依存の pull を採用）。pull 失敗時はビルドに委ねる。
PULL_DOCKERFILES=("$PROJECT_DIR/memory-service/Dockerfile")
if [ "$RUN_API" = true ]; then
    PULL_DOCKERFILES+=("$DRAIN_DOCKERFILE")
fi
grep -hE '^FROM ' "${PULL_DOCKERFILES[@]}" | awk '{print $2}' | sort -u | while read -r base_image; do
    [ -z "$base_image" ] && continue
    echo -e "  Base image を事前取得中: ${base_image}"
    docker pull "$base_image" >/dev/null 2>&1 || echo -e "${YELLOW}  (事前 pull 失敗/スキップ。ビルド時に取得を試みます)${NC}"
done

# 認証ありのサービス（8201 は権限テスト、8202 は送信役の試験）は、API テストを流すときだけ起動する
TEST_SERVICES="memory-test"
if [ "$RUN_API" = true ]; then
    TEST_SERVICES="memory-test memory-test-auth memory-test-drain"
fi

# テスト終了時にコンテナを停止・削除（Ctrl+C 含む）。起動の途中で失敗した分も消すので、up より前に登録する
cleanup_containers() {
    echo ""
    echo -e "${YELLOW}テスト用コンテナを停止・削除中...${NC}"
    remove_drain_work_dir  # down が失敗しても一時ディレクトリが残らないように、先に消す
    "${COMPOSE[@]}" down -v 2>/dev/null
    echo -e "${GREEN}✓ クリーンアップ完了${NC}"
}
trap cleanup_containers EXIT

# shellcheck disable=SC2086  # サービス名を単語に分けて渡す
"${COMPOSE[@]}" up -d --build $TEST_SERVICES 2>&1 | while read -r line; do
    echo "  $line"
done
# パイプの終了値は出力の整形のものになるので、up の終了値を取り出して確かめる（直後に読むこと）
UP_STATUS=${PIPESTATUS[0]}
if [ "$UP_STATUS" -ne 0 ]; then
    echo -e "${RED}ERROR: テスト用コンテナをビルド・起動できませんでした（docker compose up の終了値 ${UP_STATUS}）。上の出力を確認してください${NC}"
    exit 1
fi

# ヘルスチェック待機（最大30秒）
echo -e "${YELLOW}ヘルスチェック待機中...${NC}"
MAX_WAIT=30
WAITED=0
while ! curl -s --connect-timeout 2 "$MEMORY_URL/health" > /dev/null 2>&1; do
    if [ $WAITED -ge $MAX_WAIT ]; then
        echo -e "${RED}ERROR: Memory Service が ${MAX_WAIT}秒以内に起動しませんでした${NC}"
        echo ""
        echo "ログを確認してください:"
        echo "  ${COMPOSE_HINT} logs"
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
            echo "  ${COMPOSE_HINT} logs memory-test-auth"
            echo ""
            exit 1
        fi
        sleep 1
        WAITED=$((WAITED + 1))
    done
    echo -e "${GREEN}✓ Memory Service（認証あり）: OK (ポート: ${TEST_AUTH_PORT})${NC}"
    WAITED=0
    while ! curl -sf --connect-timeout 2 "$MEMORY_DRAIN_URL/health" 2>/dev/null | grep -q '"auth_required":[[:space:]]*true'; do
        if [ $WAITED -ge $MAX_WAIT ]; then
            echo -e "${RED}ERROR: 送信役の試験用の Memory Service が ${MAX_WAIT}秒以内に起動しませんでした（ポート ${TEST_DRAIN_PORT} を他のプロセスが使っていないか確認）${NC}"
            echo ""
            # コンテナは終了時に消すので、ログはここで出す
            "${COMPOSE[@]}" logs --tail 50 memory-test-drain || true
            exit 1
        fi
        sleep 1
        WAITED=$((WAITED + 1))
    done
    echo -e "${GREEN}✓ Memory Service（送信役の試験用）: OK (ポート: ${TEST_DRAIN_PORT})${NC}"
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
        RUN_UNIT=true  # Memory Service の単体テストは pytest が無くても流せる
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
    RESULTS+=("Agent Drain Tests: ${YELLOW}SKIPPED (pytest が無い)${NC}")
    RESULTS+=("Cloudflare (workerd) Tests: ${YELLOW}SKIPPED (pytest が無い)${NC}")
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

    if pytest tests/test_memory_service.py tests/test_auto_summary_worker.py tests/test_memory_backup.py tests/test_eval_context.py tests/test_trial_memory_index.py tests/test_trial_memory_report.py tests/test_retag_memories.py tests/test_backfill_headlines.py tests/test_backfill_scenes.py tests/test_prune_memory_fragments.py tests/test_export_for_d1.py tests/test_make_prod_wrangler.py tests/test_make_worker_secrets.py tests/test_code_review_hook.py tests/test_isolation.py tests/test_replay_harness.py tests/test_trial_p03a.py -v --tb=short; then
        RESULTS+=("API Tests: ${GREEN}PASSED${NC}")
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
    if ensure_packages_built && ISAC_TEST_URL="$MEMORY_AUTH_URL" pytest tests/test_permission.py tests/test_agent_roundtrip.py -v --tb=short; then
        RESULTS+=("Permission Tests: ${GREEN}PASSED${NC}")
    else
        RESULTS+=("Permission Tests: ${RED}FAILED${NC}")
        EXIT_CODE=1
    fi
    echo ""
fi

# ========================================
# 送信役の試験（Node の版を固定した認証ありのサービスに向ける。版の確認の fixture がほかの試験に効かないよう、独立して流す）
# ========================================
if [ "$RUN_API" = true ]; then
    echo "========================================"
    echo -e "${BLUE}1b2. 送信役の試験${NC}"
    echo "========================================"
    echo ""

    cd "$PROJECT_DIR"
    # 版は起動したコンテナで実測する。取れなければ空のまま渡し、試験の側で環境不一致にする
    DRAIN_NODE_ACTUAL=$(docker exec isac-memory-test-drain node -p process.versions.node 2>/dev/null) || DRAIN_NODE_ACTUAL=""
    echo "サービス側の Node: 実測 ${DRAIN_NODE_ACTUAL:-不明} / 指定 ${DRAIN_SERVICE_NODE}"
    if ISAC_TEST_URL="$MEMORY_DRAIN_URL" ISAC_TEST_SERVICE_NODE="$DRAIN_NODE_ACTUAL" \
        ISAC_TEST_SERVICE_NODE_EXPECTED="$DRAIN_SERVICE_NODE" pytest tests/test_agent_drain.py -v --tb=short; then
        RESULTS+=("Agent Drain Tests: ${GREEN}PASSED${NC}")
    else
        RESULTS+=("Agent Drain Tests: ${RED}FAILED${NC}")
        EXIT_CODE=1
    fi
    echo ""
fi

# ========================================
# Memory Service の単体テスト（Docker の中で流す。型検査を含む）
# ========================================
if { [ "$RUN_API" = true ] || [ "$RUN_UNIT" = true ]; } && [ "$PYTEST_ONLY" = false ]; then
    echo "========================================"
    echo -e "${BLUE}1c. Memory Service 単体テスト${NC}"
    echo "========================================"
    echo ""

    UNIT_STATUS=0
    UNIT_ARGS=()
    if [ "$COVERAGE_HTTP" = true ]; then
        # 合算するときは、割合を出す代わりに生データをボリュームに書かせる（集計は最後にまとめて行う）
        ISAC_COVERAGE_VOLUME="$COVERAGE_VOLUME" bash "$SCRIPT_DIR/test_service_unit.sh" || UNIT_STATUS=$?
    else
        [ "$RUN_COVERAGE" = true ] && UNIT_ARGS+=("--coverage")
        bash "$SCRIPT_DIR/test_service_unit.sh" "${UNIT_ARGS[@]}" || UNIT_STATUS=$?
    fi
    if [ "$UNIT_STATUS" -eq 0 ]; then
        RESULTS+=("Service Unit Tests: ${GREEN}PASSED${NC}")
    elif [ "$UNIT_STATUS" -eq 77 ]; then
        RESULTS+=("Service Unit Tests: ${YELLOW}SKIPPED (docker が無い)${NC}")
    else
        RESULTS+=("Service Unit Tests: ${RED}FAILED${NC}")
        EXIT_CODE=1
    fi
    echo ""
fi

# ========================================
# Cloudflare 版（workerd + D1）に、API テストと権限テストを向ける（自分で wrangler dev を起動する。ポート 8210・8211）
# ========================================
if [ "$RUN_API" = true ] && [ "$PYTEST_ONLY" = false ]; then
    echo "========================================"
    echo -e "${BLUE}1d. Cloudflare 版（workerd + D1）のテスト${NC}"
    echo "========================================"
    echo ""

    WORKER_STATUS=0
    bash "$SCRIPT_DIR/test_service_worker.sh" || WORKER_STATUS=$?
    if [ "$WORKER_STATUS" -eq 0 ]; then
        RESULTS+=("Cloudflare (workerd) Tests: ${GREEN}PASSED${NC}")
    elif [ "$WORKER_STATUS" -eq 77 ]; then
        RESULTS+=("Cloudflare (workerd) Tests: ${YELLOW}SKIPPED (docker・pytest・jq のどれかが無い)${NC}")
    else
        RESULTS+=("Cloudflare (workerd) Tests: ${RED}FAILED${NC}")
        EXIT_CODE=1
    fi
    echo ""
fi

# ========================================
# 管理画面（web/）: 単体テストと通しのテスト（自分で Memory Service の Cloudflare 版と管理画面を起動する。ポート 8220・5320）
# pytest は使わないので、pytest が無くて API テストを飛ばしたときも流す
# ========================================
if { [ "$RUN_API" = true ] || [ "${API_SKIPPED:-false}" = true ]; } && [ "$PYTEST_ONLY" = false ]; then
    echo "========================================"
    echo -e "${BLUE}1e. 管理画面（web/）のテスト${NC}"
    echo "========================================"
    echo ""

    WEB_STATUS=0
    bash "$SCRIPT_DIR/test_web.sh" || WEB_STATUS=$?
    if [ "$WEB_STATUS" -eq 0 ]; then
        RESULTS+=("Web Admin Tests: ${GREEN}PASSED${NC}")
    elif [ "$WEB_STATUS" -eq 77 ]; then
        RESULTS+=("Web Admin Tests: ${YELLOW}SKIPPED (docker か node が無い)${NC}")
    else
        RESULTS+=("Web Admin Tests: ${RED}FAILED${NC}")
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

    if ensure_packages_built && STRICT="$STRICT" bash "$SCRIPT_DIR/test_runtime_dist.sh"; then
        RESULTS+=("Runtime Dist: ${GREEN}PASSED${NC}")
    else
        RESULTS+=("Runtime Dist: ${RED}FAILED${NC}")
        EXIT_CODE=1
    fi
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
# カバレッジの集計（HTTP ごしのテスト + 単体テスト）
# ========================================
if [ "$COVERAGE_HTTP" = true ]; then
    echo "========================================"
    echo -e "${BLUE}7. Memory Service のカバレッジ${NC}"
    echo "========================================"
    echo ""

    # 生データは、サービスのプロセスが終わるときに書かれる。ここまでのテストがすべてサービスを呼び終えているので、止めてから集計する
    "${COMPOSE[@]}" stop > /dev/null 2>&1 || true
    COVERAGE_STATUS=0
    bash "$SCRIPT_DIR/test_service_coverage.sh" "$COVERAGE_VOLUME" || COVERAGE_STATUS=$?
    if [ "$COVERAGE_STATUS" -eq 0 ] && [ "${API_SKIPPED:-false}" = true ]; then
        # API テストと権限テストを流していないので、表の割合はその分だけ低い（合算として読まないこと）
        RESULTS+=("Coverage Report: ${YELLOW}PARTIAL (pytest が無く、API テストと権限テストの分が入っていない)${NC}")
    elif [ "$COVERAGE_STATUS" -eq 0 ]; then
        RESULTS+=("Coverage Report: ${GREEN}PASSED${NC}")
    else
        RESULTS+=("Coverage Report: ${RED}FAILED${NC}")
        EXIT_CODE=1
    fi
    echo ""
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
apply_strict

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
