#!/bin/bash
# 管理画面（web/）のテスト。
#
#   1. 単体テスト（Vitest）と型検査（tsc --noEmit）
#   2. 通しのテスト（Playwright。web/e2e/）:
#      Memory Service の Cloudflare 版を、tests/test_service_worker.sh と同じ方法（Docker の中の wrangler dev。workerd + D1）で
#      認証ありで起動し、テスト用の利用者と記憶を置き、管理画面をローカル（vite の dev サーバー）で起動して、ブラウザで操作する。
#
# テスト用の利用者（キーは起動のたびに作る）:
# （ID はどれも <名前>@example.com）
#   boss  … 全体の管理者
#   alice … p1 のメンバー（member）
#   carol … p1 の admin（全体の管理者ではない）
#   dave  … p2 だけのメンバー
# 記憶は p1 と p2 に置く。p3 は取り込み（インポート）の先で、空のまま始める。
#
# Playwright は公式のイメージ（mcr.microsoft.com/playwright。web/package.json の @playwright/test と同じ版）の中で、
# --network host で動かす（ホストに Chromium の動く共有ライブラリが無くてもよい）。
# 管理画面のクッキーは Secure なので、http://localhost で開く（Chromium は localhost を安全な場所として扱い、Secure のクッキーを送る）。
#
# 使い方: bash tests/test_web.sh
# 終了コード: 0 = 成功、1 = 失敗、77 = docker か node が無くて流せなかった
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
SERVICE_DIR="${PROJECT_DIR}/memory-service"
WEB_DIR="${PROJECT_DIR}/web"
BUILD_IMAGE="isac-memory-build"
ADMIN_KEY="isac_test_admin_key_web_12345"
# テスト用のポート（Docker 版のテスト用の 8200・8201、Cloudflare 版のテスト用の 8210・8211 と分ける）
MS_PORT="${ISAC_WEB_TEST_MS_PORT:-8220}"
WEB_PORT="${ISAC_WEB_TEST_PORT:-5320}"
MS_URL="http://127.0.0.1:${MS_PORT}"
WEB_URL="http://localhost:${WEB_PORT}"
CONTAINER="isac-memory-web-test"
WEB_LOG=""
WEB_PID=""

if ! command -v docker > /dev/null 2>&1; then
    echo "SKIPPED: docker が無い"
    exit 77
fi
# node は nvm で入れていることが多いので、PATH に無ければ nvm を読み込んでみる
if ! command -v node > /dev/null 2>&1 && [ -s "${NVM_DIR:-${HOME}/.nvm}/nvm.sh" ]; then
    # shellcheck disable=SC1091
    . "${NVM_DIR:-${HOME}/.nvm}/nvm.sh" > /dev/null 2>&1 || true
fi
if ! command -v node > /dev/null 2>&1 || ! command -v npm > /dev/null 2>&1; then
    echo "SKIPPED: node が無い"
    exit 77
fi

# Playwright のイメージの版は、web/package.json の @playwright/test と同じにする（違うとブラウザが合わない）
PW_VERSION="$(node -e 'const p=require(process.argv[1]); process.stdout.write((p.devDependencies||{})["@playwright/test"]||"")' "${WEB_DIR}/package.json")"
if [ -z "${PW_VERSION}" ]; then
    echo "FAILED: web/package.json に @playwright/test が無い"
    exit 1
fi
PW_IMAGE="mcr.microsoft.com/playwright:v${PW_VERSION}-noble"

echo "--- 管理画面（web/）のテスト ---"
if [ -n "$(docker ps -q --filter "name=^${CONTAINER}\$")" ]; then
    echo "FAILED: コンテナ ${CONTAINER} が動いている（ほかの実行の途中か、前回の残り）"
    echo "  残りなら消してから流し直す: docker rm -f ${CONTAINER}"
    exit 1
fi
if curl -s --connect-timeout 2 --max-time 3 -o /dev/null "http://127.0.0.1:${WEB_PORT}/" 2>/dev/null \
    || curl -s --connect-timeout 2 --max-time 3 -o /dev/null "http://[::1]:${WEB_PORT}/" 2>/dev/null; then
    echo "FAILED: ポート ${WEB_PORT} をほかのプロセスが使っている（ISAC_WEB_TEST_PORT で変えられる）"
    exit 1
fi

cd "${WEB_DIR}"
# 依存を入れていなければ入れる（Node 26 では better-sqlite3 のビルドを避けるため --ignore-scripts のあとに void prepare）
if [ ! -d node_modules/@playwright/test ] || [ ! -d node_modules/void ]; then
    echo "依存を入れる（npm ci）..."
    npm ci --ignore-scripts > /dev/null
fi
[ -d .void ] || npx void prepare > /dev/null

STATUS=0

echo ""
echo "--- 単体テスト（Vitest）と型検査 ---"
npx vitest run || STATUS=1
npx tsc --noEmit && echo "✓ 型検査" || { echo "✗ 型検査"; STATUS=1; }

echo ""
echo "--- 通しのテスト（Playwright） ---"
docker build -q --target build -t "${BUILD_IMAGE}" "${SERVICE_DIR}" > /dev/null
if ! docker image inspect "${PW_IMAGE}" > /dev/null 2>&1; then
    echo "Playwright のイメージを取得する（${PW_IMAGE}）..."
    docker pull -q "${PW_IMAGE}" > /dev/null
fi

cleanup() {
    if [ -n "${WEB_PID}" ]; then
        kill "${WEB_PID}" > /dev/null 2>&1 || true
        wait "${WEB_PID}" 2> /dev/null || true
    fi
    docker rm -f "${CONTAINER}" > /dev/null 2>&1 || true
    [ -n "${WEB_LOG}" ] && rm -f "${WEB_LOG}"
}
trap cleanup EXIT

# Memory Service（Cloudflare 版。認証あり）を起動する。tests/test_service_worker.sh の start_worker と同じ形
docker run -d --name "${CONTAINER}" -p "127.0.0.1:${MS_PORT}:8787" \
    -e WRANGLER_SEND_METRICS=false -e CI=1 -e SSL_CERT_FILE=/tmp/ca.pem \
    -v "${SERVICE_DIR}/migrations:/app/migrations:ro" \
    -v "${SERVICE_DIR}/wrangler.toml:/app/wrangler.toml:ro" \
    "${BUILD_IMAGE}" sh -c '
        node -e "process.stdout.write(require(\"node:tls\").rootCertificates.join(\"\n\"))" > /tmp/ca.pem &&
        npx wrangler d1 migrations apply DB --local &&
        exec npx wrangler dev --ip 0.0.0.0 --port 8787 --var "ADMIN_API_KEY:$1"' sh "${ADMIN_KEY}" > /dev/null

waited=0
while ! curl -sf --connect-timeout 2 --max-time 5 "${MS_URL}/health" 2>/dev/null | grep -q '"auth_required":[[:space:]]*true'; do
    if [ "${waited}" -ge 90 ] || [ -z "$(docker ps -q --filter "name=^${CONTAINER}\$")" ]; then
        echo "FAILED: ${CONTAINER} が起動しない（${MS_URL}）"
        docker logs "${CONTAINER}" 2>&1 | tail -30
        exit 1
    fi
    sleep 1
    waited=$((waited + 1))
done
echo "✓ Memory Service（Cloudflare 版・認証あり）: ${MS_URL}"

# Memory Service を共有の管理者キーで呼ぶ。$1 = メソッド、$2 = パス、$3 = 本文。応答の本文を出し、2xx でなければ失敗にする
ms_call() {
    # $1 = キー、$2 = メソッド、$3 = パス、$4 = 本文。2xx でなければ応答を標準エラーに出して失敗にする
    local out code
    out="$(curl -s -w '\n%{http_code}' -X "$2" "${MS_URL}$3" -H "X-API-Key: $1" -H 'Content-Type: application/json' -d "$4")"
    code="${out##*$'\n'}"
    out="${out%$'\n'*}"
    case "${code}" in
        2??) printf '%s\n' "${out}" ;;
        *) echo "FAILED: $2 $3 → ${code}: ${out}" >&2; return 1 ;;
    esac
}
ms_admin() {
    ms_call "${ADMIN_KEY}" "$@"
}
# 標準入力の JSON から項目を 1 つ読む（jq を要らなくするため node で読む）
json_field() {
    node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{const v=JSON.parse(s)[process.argv[1]];if(v===undefined||v===null)process.exit(1);process.stdout.write(String(v));})' "$1"
}
# 利用者を作って API キーを出す。$1 = ID、$2 = role
create_user() {
    ms_admin POST /admin/users "{\"id\":\"$1\",\"role\":\"$2\"}" | json_field api_key
}

BOSS_KEY="$(create_user boss@example.com admin)"
ALICE_KEY="$(create_user alice@example.com member)"
CAROL_KEY="$(create_user carol@example.com member)"
DAVE_KEY="$(create_user dave@example.com member)"
ms_admin POST /projects/p1/members '{"user_id":"alice@example.com","role":"member"}' > /dev/null
ms_admin POST /projects/p1/members '{"user_id":"carol@example.com","role":"admin"}' > /dev/null
ms_admin POST /projects/p2/members '{"user_id":"dave@example.com","role":"member"}' > /dev/null

# 記憶を置く（boss が書く。p1 に 3 件（特殊文字を含む）、p2 に 1 件）
store_memory() {
    # $1 = scope_id、$2 = 本文（JSON の文字列として正しいもの）
    ms_call "${BOSS_KEY}" POST /store \
        "{\"content\":$2,\"headline\":\"通しのテストの記憶の見出し\",\"type\":\"knowledge\",\"scope\":\"project\",\"scope_id\":\"$1\",\"category\":\"test\",\"tags\":[\"e2e\"]}" > /dev/null
}
store_memory p1 '"p1 の記憶 1: 管理画面の通しのテスト"'
store_memory p1 '"p1 の記憶 2: <b>\"引用\"</b> & \\ 😀\n2 行目"'
store_memory p1 '"p1 の記憶 3: API の決まり"'
store_memory p2 '"p2 だけの記憶: alice には見えない"'
echo "✓ 利用者（boss・alice・carol・dave）と記憶（p1 に 3 件、p2 に 1 件）"

# 管理画面を起動する（SESSION_SECRET は起動のたびに作る。値は web/.env ではなく環境変数で渡し、利用者の .env を変えない）
SESSION_SECRET="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))')"
WEB_LOG="$(mktemp)"
SESSION_SECRET="${SESSION_SECRET}" MEMORY_SERVICE_URL="${MS_URL}" \
    node ./node_modules/vite/bin/vite.js --port "${WEB_PORT}" --strictPort > "${WEB_LOG}" 2>&1 &
WEB_PID=$!
waited=0
while ! curl -sf --connect-timeout 2 --max-time 5 -o /dev/null "${WEB_URL}/login" 2>/dev/null; do
    if [ "${waited}" -ge 60 ] || ! kill -0 "${WEB_PID}" 2> /dev/null; then
        echo "FAILED: 管理画面が起動しない（${WEB_URL}）"
        tail -30 "${WEB_LOG}"
        exit 1
    fi
    sleep 1
    waited=$((waited + 1))
done
echo "✓ 管理画面: ${WEB_URL}"

# Playwright を流す（web/ を /work に置いて、ホストの node_modules の @playwright/test を使う。--trace off）
PW_STATUS=0
docker run --rm --network host --ipc host \
    --user "$(id -u):$(id -g)" -e HOME=/tmp -e NPM_CONFIG_UPDATE_NOTIFIER=false \
    -v "${WEB_DIR}:/work" -w /work \
    -e "WEB_URL=${WEB_URL}" -e "MS_URL=${MS_URL}" -e "ADMIN_KEY=${ADMIN_KEY}" \
    -e "BOSS_KEY=${BOSS_KEY}" -e "ALICE_KEY=${ALICE_KEY}" -e "CAROL_KEY=${CAROL_KEY}" -e "DAVE_KEY=${DAVE_KEY}" \
    "${PW_IMAGE}" npx playwright test --trace off || PW_STATUS=$?
if [ "${PW_STATUS}" -ne 0 ]; then
    STATUS=1
    echo "--- 管理画面のログ（最後の 30 行） ---"
    tail -30 "${WEB_LOG}"
fi

echo ""
if [ "${STATUS}" -eq 0 ]; then
    echo "すべてのテストが成功しました（管理画面）"
else
    echo "FAILED: 管理画面のテスト"
fi
exit "${STATUS}"
