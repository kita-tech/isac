#!/bin/bash
# Memory Service（TypeScript 版）のテスト。書き直しの間、Python 版のテストと並べて流す（docs/DESIGN_memory_service_ts.md §12）。
#
#   1. 単体テスト: Docker の中で `npm test`（Python 版から作った正解データとの一致、認証・権限、同時の書き込み、マイグレーション）
#   2. 既存のテストを TypeScript 版に向ける: Python 版のために書かれた API テスト・権限テスト（認証あり。ポート 8301）・
#      フック・統合・todo のテストが、TypeScript 版（ポート 8300）でもそのまま通ること（書き直しの終わりの条件）
#   3. 突き合わせ: TypeScript 版（ポート 8300）と Python 版（ポート 8200）に同じ要求を送り、応答を比べる（tests/test_ts_parity.py）
#
# ホストに node は要らない（Docker の中で動かす）。2・3 は pytest が要る。3 は起動済みの Python 版のテスト用サービスも要る
# （tests/run_all_tests.sh から呼ぶと起動済み。無ければ 3 は飛ばされる）。
#
# 使い方: bash tests/test_ts_service.sh [--unit-only]
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVICE_DIR="$(dirname "$SCRIPT_DIR")/memory-service"
COMPOSE_PROJECT="isac-memory-test-ts"
COMPOSE_FILE="${SERVICE_DIR}/docker-compose.test-ts.yml"
BUILD_IMAGE="isac-memory-ts-build"
TS_URL="http://localhost:8300"
TS_AUTH_URL="http://localhost:8301"
UNIT_ONLY=false
[ "${1:-}" = "--unit-only" ] && UNIT_ONLY=true

if ! command -v docker > /dev/null 2>&1; then
    echo "SKIPPED: docker が無い"
    exit 77
fi

echo "--- TypeScript 版: 単体テスト ---"
# ビルド用の段（依存とソース入り）を作り、テストと正解データ・マイグレーションを読み取り専用で重ねて流す
docker build -q -f "${SERVICE_DIR}/Dockerfile.ts" --target build -t "${BUILD_IMAGE}" "${SERVICE_DIR}" > /dev/null
UNIT_LOG=$(mktemp)
docker run --rm \
    -v "${SERVICE_DIR}/test:/app/test:ro" \
    -v "${SERVICE_DIR}/migrations:/app/migrations:ro" \
    "${BUILD_IMAGE}" sh -c 'npx tsc --noEmit && npm test' > "${UNIT_LOG}" 2>&1 || true
# 成否は「fail 0 かつ pass が 1 以上」で見る（型検査で止まると、どちらの行も出ない）
if ! grep -q "^# fail 0$" "${UNIT_LOG}" || ! grep -Eq "^# pass [1-9]" "${UNIT_LOG}"; then
    grep -E "^(not ok|# (tests|pass|fail))|error" "${UNIT_LOG}" | head -40 || true
    rm -f "${UNIT_LOG}"
    echo "FAILED: TypeScript 版の単体テスト（型検査を含む）"
    exit 1
fi
grep -E "^# (tests|pass|fail)" "${UNIT_LOG}"
rm -f "${UNIT_LOG}"

if [ "${UNIT_ONLY}" = true ]; then
    exit 0
fi

if ! command -v pytest > /dev/null 2>&1; then
    echo "SKIPPED: pytest が無い（既存のテストと突き合わせ）"
    exit 77
fi
cleanup() {
    docker compose -p "${COMPOSE_PROJECT}" -f "${COMPOSE_FILE}" down -v > /dev/null 2>&1 || true
}
trap cleanup EXIT
cleanup
docker compose -p "${COMPOSE_PROJECT}" -f "${COMPOSE_FILE}" up -d --build memory-test-ts memory-test-ts-auth > /dev/null 2>&1
for _ in $(seq 1 30); do
    if curl -sf --max-time 2 "${TS_URL}/health" 2> /dev/null | grep -q '"service":"isac-memory"' \
        && curl -sf --max-time 2 "${TS_AUTH_URL}/health" 2> /dev/null | grep -q '"auth_required":true'; then
        break
    fi
    sleep 1
done
if ! curl -sf --max-time 2 "${TS_URL}/health" > /dev/null 2>&1 || ! curl -sf --max-time 2 "${TS_AUTH_URL}/health" > /dev/null 2>&1; then
    echo "FAILED: TypeScript 版が起動しない"
    docker compose -p "${COMPOSE_PROJECT}" -f "${COMPOSE_FILE}" logs --tail 20 || true
    exit 1
fi
cd "$(dirname "$SCRIPT_DIR")"

echo "--- TypeScript 版: 既存のテストを TypeScript 版に向ける ---"
# 失敗したら、どのテストかが分かるように末尾を出す
run_against_ts() {
    local label="$1"
    shift
    local log
    log="$(mktemp)"
    local passed
    if "$@" > "${log}" 2>&1; then
        # 終了コードが 0 でも、全部が飛ばされていることがある（向き先が認証なしのときの権限テストなど）。通った数が 1 以上あることを確かめる
        passed="$(sed 's/\x1b\[[0-9;]*m//g' "${log}" | grep -E "[1-9][0-9]* passed|^PASSED: [1-9][0-9]*" | tail -1)"
        if [ -z "${passed}" ]; then
            sed 's/\x1b\[[0-9;]*m//g' "${log}" | tail -20
            rm -f "${log}"
            echo "FAILED: ${label}（1 件も実行されなかった）"
            exit 1
        fi
        echo "${label}: ${passed}"
        rm -f "${log}"
    else
        sed 's/\x1b\[[0-9;]*m//g' "${log}" | tail -40
        rm -f "${log}"
        echo "FAILED: ${label}（TypeScript 版に向けた既存のテスト）"
        exit 1
    fi
}
run_against_ts "API" env ISAC_TEST_URL="${TS_URL}" pytest tests/test_memory_service.py tests/test_auto_summary_worker.py tests/test_eval_context.py tests/test_retag_memories.py -q --tb=short -p no:cacheprovider
run_against_ts "権限（認証あり）" env ISAC_TEST_URL="${TS_AUTH_URL}" pytest tests/test_permission.py -q --tb=short -p no:cacheprovider
run_against_ts "フック" env MEMORY_SERVICE_URL="${TS_URL}" bash tests/test_hooks.sh
run_against_ts "統合" env MEMORY_SERVICE_URL="${TS_URL}" bash tests/test_integration.sh
run_against_ts "todo" env MEMORY_SERVICE_URL="${TS_URL}" bash tests/test_todo.sh

echo "--- TypeScript 版: Python 版との突き合わせ ---"
# -rs: 飛ばしたテストの理由を出す。Python 版が動いていなければ全部が飛ばされるので、その場合は「飛ばした」と返す
OUT=$(ISAC_PARITY_TS_URL="${TS_URL}" pytest tests/test_ts_parity.py -q -rs --tb=short -p no:cacheprovider 2>&1) && STATUS=0 || STATUS=$?
printf '%s\n' "${OUT}" | tail -15
if [ "${STATUS}" -ne 0 ]; then
    exit 1
fi
if ! printf '%s\n' "${OUT}" | grep -Eq "[0-9]+ passed"; then
    echo "SKIPPED: Python 版のテスト用サービスが動いていない（突き合わせ）"
    exit 77
fi
