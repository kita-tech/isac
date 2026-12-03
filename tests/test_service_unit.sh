#!/bin/bash
# Memory Service の単体テスト（型検査を含む）。Docker の中で流すので、ホストに node は要らない。
#
#   - Python 版だった頃の実装から作った正解データ（memory-service/test/fixtures/）との一致
#   - 認証・権限、同時の書き込み、マイグレーション、検索の照合、管理・取り込み
#
# HTTP ごしのテスト（tests/test_memory_service.py など）は、tests/run_all_tests.sh がテスト用のサービスを起動して流す。
#
# 使い方: bash tests/test_service_unit.sh [--coverage]
#   --coverage  単体テストが通ったソースの行の割合を出す（Node 標準のカバレッジ）
#
# 環境変数 ISAC_COVERAGE_VOLUME（Docker のボリュームの名前）があるときは、割合を出す代わりに、V8 のカバレッジの生データを
# そのボリュームの unit/ に書く（tests/run_all_tests.sh --coverage が、HTTP ごしのテストの分と合わせて集計する。
# tests/test_service_coverage.sh）。
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVICE_DIR="$(dirname "$SCRIPT_DIR")/memory-service"
BUILD_IMAGE="isac-memory-build"
TEST_COMMAND='npx tsc --noEmit && npm test'
[ "${1:-}" = "--coverage" ] && TEST_COMMAND='npx tsc --noEmit && npm run test:coverage'
COVERAGE_MOUNT=()
if [ -n "${ISAC_COVERAGE_VOLUME:-}" ]; then
    TEST_COMMAND='npx tsc --noEmit && rm -rf /coverage/unit && NODE_V8_COVERAGE=/coverage/unit npm run test:v8-coverage'
    COVERAGE_MOUNT=(-v "${ISAC_COVERAGE_VOLUME}:/coverage")
fi

if ! command -v docker > /dev/null 2>&1; then
    echo "SKIPPED: docker が無い"
    exit 77
fi

echo "--- Memory Service: 単体テスト ---"
# ビルド用の段（依存とソース入り）を作り、テストと正解データ・マイグレーションを読み取り専用で重ねて流す
docker build -q --target build -t "${BUILD_IMAGE}" "${SERVICE_DIR}" > /dev/null
UNIT_LOG=$(mktemp)
docker run --rm \
    -v "${SERVICE_DIR}/test:/app/test:ro" \
    -v "${SERVICE_DIR}/migrations:/app/migrations:ro" \
    "${COVERAGE_MOUNT[@]}" \
    "${BUILD_IMAGE}" sh -c "${TEST_COMMAND}" > "${UNIT_LOG}" 2>&1 || true
# 成否は「fail 0 かつ pass が 1 以上」で見る（型検査で止まると、どちらの行も出ない）
if ! grep -q "^# fail 0$" "${UNIT_LOG}" || ! grep -Eq "^# pass [1-9]" "${UNIT_LOG}"; then
    grep -E "^(not ok|# (tests|pass|fail))|error" "${UNIT_LOG}" | head -40 || true
    rm -f "${UNIT_LOG}"
    echo "FAILED: Memory Service の単体テスト（型検査を含む）"
    exit 1
fi
grep -E "^# (tests|pass|fail)" "${UNIT_LOG}"
# --coverage のときは、ファイルごとの割合も出す
sed -n "/^# start of coverage report/,/^# end of coverage report/p" "${UNIT_LOG}"
rm -f "${UNIT_LOG}"

