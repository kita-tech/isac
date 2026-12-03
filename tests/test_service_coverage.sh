#!/bin/bash
# Memory Service のカバレッジの集計（HTTP ごしのテストと単体テストの合算）。tests/run_all_tests.sh --coverage が最後に呼ぶ。
#
# 前提: Docker のボリューム（第 1 引数）に、V8 のカバレッジの生データが入っていること。
#   http/・http-auth/  テスト用のサービス（memory-service/docker-compose.coverage.yml）が、止まるときに書く
#   unit/              単体テスト（tests/test_service_unit.sh。ISAC_COVERAGE_VOLUME つき）が書く
# 生データを 1 つにまとめ、c8 でソースマップをたどって src/ の行に戻し、ファイルごとの割合を出す。
#
# 使い方: bash tests/test_service_coverage.sh <ボリュームの名前>
# 終了コード: 0 = 集計できた / 1 = 生データが足りない・集計に失敗 / 77 = docker が無い
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVICE_DIR="$(dirname "$SCRIPT_DIR")/memory-service"
BUILD_IMAGE="isac-memory-build"
VOLUME="${1:?使い方: bash tests/test_service_coverage.sh <ボリュームの名前>}"

if ! command -v docker > /dev/null 2>&1; then
    echo "SKIPPED: docker が無い"
    exit 77
fi

echo "--- Memory Service: カバレッジ（HTTP ごしのテスト + 単体テスト） ---"
docker build -q --target build -t "${BUILD_IMAGE}" "${SERVICE_DIR}" > /dev/null

# コンテナの中で流す集計。
#   - 生データは、置き場ごとに名前を変えて 1 つのディレクトリに集める（c8 は 1 階層しか読まない。置き場が違うと同じ名前がありうる）
#   - バンドルを作り直す（生データが指すファイルを、同じ内容で同じ場所に置く。単体テストの方は、生データの中のソースマップで足りる）
#   - c8 には --include を付けない: --exclude-after-remap と一緒に使うと、除外の判定にファイルの URL（file:///...）が渡って
#     どのパターンにも当たらず、すべての範囲が捨てられて「全ファイル 100%」になる（c8 12.0.0・v8-to-istanbul 9.3.0 で確認）。
#     代わりに、**/ で始まる除外だけを使う（URL にも当たる）
# shellcheck disable=SC2016  # コンテナの中のシェルで展開する
REPORT_COMMAND='
set -e
mkdir -p /tmp/v8
for d in http http-auth unit; do
    n=0
    for f in /coverage/"$d"/coverage-*.json; do
        [ -e "$f" ] || continue
        cp "$f" "/tmp/v8/$d-$(basename "$f")"
        n=$((n + 1))
    done
    echo "# 生データ $d: $n 件"
    if [ "$n" -eq 0 ]; then
        echo "ERROR: $d の生データが無い（サービスが SIGTERM で終われなかった、または単体テストが生データを書いていない）"
        exit 1
    fi
done
npm run -s build:coverage
npx c8 report --temp-directory /tmp/v8 --reporter text --exclude-after-remap \
    --exclude "**/node_modules/**" --exclude "**/test/**" --exclude "**/dist/**" --exclude "**/dist-test/**"
'
COVERAGE_LOG=$(mktemp)
STATUS=0
docker run --rm -v "${VOLUME}:/coverage:ro" "${BUILD_IMAGE}" sh -c "${REPORT_COMMAND}" > "${COVERAGE_LOG}" 2>&1 || STATUS=$?
cat "${COVERAGE_LOG}"
# 集計の表に src/ のファイルが 1 つも無ければ失敗（除外の誤りで空の表になっても、成功と表示しない）
if [ "${STATUS}" -ne 0 ] || ! grep -Eq '^[[:space:]]+app\.ts[[:space:]]+\|' "${COVERAGE_LOG}"; then
    rm -f "${COVERAGE_LOG}"
    echo "FAILED: カバレッジの集計"
    exit 1
fi
rm -f "${COVERAGE_LOG}"
