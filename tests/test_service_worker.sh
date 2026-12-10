#!/bin/bash
# Cloudflare 版の Memory Service（Workers + D1）を、Cloudflare のローカル実行環境（workerd。`wrangler dev`）で起動して、
# HTTP ごしのテストを流す。Cloudflare の差し込み口（memory-service/src/db/d1.ts）と入口（src/entry-worker.ts）を、
# 本物の workerd と D1 の上で確かめる（docs/DESIGN_memory_service_ts.md §21.2 の 10）。Cloudflare のアカウントは要らない。
#
#   - 認証なしで起動したもの（ALLOW_NO_AUTH=true。手元の検証用の設定）に、API テスト（tests/test_memory_service.py）
#   - 認証ありで起動したもの（REQUIRE_AUTH=false を渡しても、入口が認証を有効にする）に、権限テスト（tests/test_permission.py）
#   - Cloudflare 版に固有の動き（認証の強制、回数制限を数えない、呼び出し元の IP の取り方）
#
# wrangler は Docker の中（単体テストと同じビルドの段のイメージ）で動かすので、ホストに node は要らない。
#
# 使い方: bash tests/test_service_worker.sh [--full]
#   --full  Memory Service を使うほかのテスト（自動要約・評価・付け直しなどの pytest、フック・統合・Todo のシェル）も流す
#
# 終了コード: 0 = 成功、1 = 失敗、77 = docker・pytest・jq のどれかが無くて流せなかった
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
SERVICE_DIR="${PROJECT_DIR}/memory-service"
BUILD_IMAGE="isac-memory-build"
ADMIN_KEY="isac_test_admin_key_12345"
# テスト用のポート（Docker 版のテスト用の 8200・8201 と分ける）
PORT="${ISAC_WORKER_TEST_PORT:-8210}"
AUTH_PORT="${ISAC_WORKER_TEST_AUTH_PORT:-8211}"
URL="http://127.0.0.1:${PORT}"
AUTH_URL="http://127.0.0.1:${AUTH_PORT}"
CONTAINER="isac-memory-worker-test"
AUTH_CONTAINER="isac-memory-worker-test-auth"

RUN_FULL=false
for arg in "$@"; do
    case "$arg" in
        --full) RUN_FULL=true ;;
        *) echo "使い方: bash tests/test_service_worker.sh [--full]" >&2; exit 1 ;;
    esac
done

if ! command -v docker > /dev/null 2>&1; then
    echo "SKIPPED: docker が無い"
    exit 77
fi
if ! command -v pytest > /dev/null 2>&1; then
    echo "SKIPPED: pytest が無い"
    exit 77
fi

if ! command -v jq > /dev/null 2>&1; then
    echo "SKIPPED: jq が無い"
    exit 77
fi

echo "--- Memory Service: Cloudflare 版（workerd + D1）のテスト ---"
# 同じ名前のコンテナが動いていたら、ほかの実行の途中なので消さずに止める（消すと、そちらのテストが接続エラーで落ちる）
for name in "${CONTAINER}" "${AUTH_CONTAINER}"; do
    if [ -n "$(docker ps -q --filter "name=^${name}\$")" ]; then
        echo "FAILED: コンテナ ${name} が動いている（ほかの実行の途中か、前回の残り）"
        echo "  残りなら消してから流し直す: docker rm -f ${CONTAINER} ${AUTH_CONTAINER}"
        exit 1
    fi
done
docker build -q --target build -t "${BUILD_IMAGE}" "${SERVICE_DIR}" > /dev/null

cleanup() {
    docker rm -f "${CONTAINER}" "${AUTH_CONTAINER}" > /dev/null 2>&1 || true
}
trap cleanup EXIT
cleanup

# wrangler dev を起動する。$1 = コンテナ名、$2 = ホストのポート、残り = wrangler dev に渡す変数（--var NAME:値）
#   - workerd は外向きの通信用に CA 証明書を探し、無いと起動しない。ビルドの段のイメージには無いので、Node が持つものを書き出して渡す
#   - D1 のスキーマは、本番と同じく wrangler でマイグレーションを当てて作る（起動のたびに空から）
start_worker() {
    local name="$1" port="$2"
    shift 2
    docker run -d --name "${name}" -p "127.0.0.1:${port}:8787" \
        -e WRANGLER_SEND_METRICS=false -e CI=1 -e SSL_CERT_FILE=/tmp/ca.pem \
        -v "${SERVICE_DIR}/migrations:/app/migrations:ro" \
        -v "${SERVICE_DIR}/wrangler.toml:/app/wrangler.toml:ro" \
        "${BUILD_IMAGE}" sh -c '
            node -e "process.stdout.write(require(\"node:tls\").rootCertificates.join(\"\n\"))" > /tmp/ca.pem &&
            npx wrangler d1 migrations apply DB --local &&
            exec npx wrangler dev --ip 0.0.0.0 --port 8787 "$@"' sh "$@" > /dev/null
}

# 起動を待つ。$1 = URL、$2 = /health の auth_required に期待する値、$3 = コンテナ名
wait_ready() {
    local url="$1" auth="$2" name="$3" waited=0
    while ! curl -sf --connect-timeout 2 --max-time 5 "${url}/health" 2>/dev/null | grep -q "\"auth_required\":[[:space:]]*${auth}"; do
        if [ "${waited}" -ge 90 ] || [ -z "$(docker ps -q --filter "name=^${name}\$")" ]; then
            echo "FAILED: ${name} が起動しない（${url}）"
            docker logs "${name}" 2>&1 | tail -30
            exit 1
        fi
        sleep 1
        waited=$((waited + 1))
    done
}

# 認証なし: 手元の検証用の設定。候補の数は毎回記録する（Docker 版のテスト用の設定と同じ）
start_worker "${CONTAINER}" "${PORT}" \
    --var ALLOW_NO_AUTH:true --var "ADMIN_API_KEY:${ADMIN_KEY}" --var CANDIDATE_WARN_RATIO:0
# 認証あり: 認証を外す設定（REQUIRE_AUTH=false、true でない ALLOW_NO_AUTH）と回数制限を渡しても、認証は有効で、回数は数えない
start_worker "${AUTH_CONTAINER}" "${AUTH_PORT}" \
    --var ALLOW_NO_AUTH:1 --var REQUIRE_AUTH:false --var "ADMIN_API_KEY:${ADMIN_KEY}" --var RATE_LIMIT_REQUESTS:1
wait_ready "${URL}" false "${CONTAINER}"
wait_ready "${AUTH_URL}" true "${AUTH_CONTAINER}"
echo "✓ 起動: 認証なし ${URL}、認証あり ${AUTH_URL}"

STATUS=0
cd "${PROJECT_DIR}"

echo ""
echo "--- API テスト（認証なしで起動した Cloudflare 版に） ---"
ISAC_TEST_URL="${URL}" MEMORY_SERVICE_URL="${URL}" pytest tests/test_memory_service.py -q --tb=short -p no:cacheprovider || STATUS=1

echo ""
echo "--- 権限テスト（認証ありで起動した Cloudflare 版に） ---"
ISAC_TEST_URL="${AUTH_URL}" pytest tests/test_permission.py -q --tb=short -p no:cacheprovider || STATUS=1

echo ""
echo "--- Cloudflare 版に固有の動き ---"
PASSED=0
FAILED=0
check() {
    # $1 = 説明、$2 = 実際の値、$3 = 期待する値
    if [ "$2" = "$3" ]; then
        PASSED=$((PASSED + 1))
        echo "✓ PASS: $1"
    else
        FAILED=$((FAILED + 1))
        echo "✗ FAIL: $1（実際: $2、期待: $3）"
    fi
}
http_code() {
    curl -s -o /dev/null -w '%{http_code}' --max-time 30 "$@"
}
STORE_BODY='{"headline": "worker のテストの記憶の見出し", "content": "worker のテスト", "type": "knowledge", "scope": "project", "scope_id": "worker-test"}'

# 認証: 外す設定を渡していても有効
check "認証を外す設定（REQUIRE_AUTH=false・ALLOW_NO_AUTH=1）でも、キーなしの検索は 401" \
    "$(http_code "${AUTH_URL}/search?query=x")" "401"
check "キーなしの保存は 401" \
    "$(http_code -X POST "${AUTH_URL}/store" -H "Content-Type: application/json" -d "${STORE_BODY}")" "401"
check "誤ったキーは 401" "$(http_code -H "X-API-Key: wrong" "${AUTH_URL}/search?query=x")" "401"
check "管理者キーは通る" "$(http_code -H "X-API-Key: ${ADMIN_KEY}" "${AUTH_URL}/search?query=x")" "200"
check "/health は認証なしで応答する" "$(http_code "${AUTH_URL}/health")" "200"

# 回数制限: RATE_LIMIT_REQUESTS=1 でも、2 回目以降が 429 にならない
CODES=""
IDS="[]"
for _ in 1 2 3; do
    STORED=$(curl -s -w '\n%{http_code}' --max-time 30 -X POST "${AUTH_URL}/store" -H "Content-Type: application/json" \
        -H "X-API-Key: ${ADMIN_KEY}" -H "x-isac-client-ip: 8.8.8.8" -d "${STORE_BODY}") || true
    CODES="${CODES}$(printf '%s\n' "${STORED}" | tail -n 1) "
    IDS=$(printf '%s\n' "${STORED}" | sed '$d' | jq -c --argjson ids "${IDS}" '$ids + [.id // empty]' 2>/dev/null || echo "${IDS}")
done
check "回数制限（RATE_LIMIT_REQUESTS=1）を渡しても、数えない" "${CODES}" "200 200 200 "

# 呼び出し元の IP: Docker 版の入口が使うヘッダ（x-isac-client-ip）を信じない。上の 3 回の保存の監査ログで見る
AUDIT=$(curl -s --max-time 30 -H "X-API-Key: ${ADMIN_KEY}" "${AUTH_URL}/admin/audit-logs?limit=100") || true
MINE=$(printf '%s\n' "${AUDIT}" | jq -c --argjson ids "${IDS}" '[.logs[] | select(.action == "store_memory" and (.resource_id as $id | $ids | index($id)))]' 2>/dev/null) || MINE="[]"
check "保存が監査ログに 3 件残る" "$(printf '%s\n' "${MINE}" | jq -r 'length')" "3"
check "利用者が送った x-isac-client-ip を、呼び出し元の IP として記録しない" \
    "$(printf '%s\n' "${MINE}" | jq -r '[.[] | select(.ip_address == "8.8.8.8")] | length')" "0"
check "呼び出し元の IP は、実行環境が付けた値（CF-Connecting-IP）が入る" \
    "$(printf '%s\n' "${MINE}" | jq -r '[.[] | select((.ip_address // "") | test("^[0-9a-fA-F:.]+$"))] | length')" "3"

# D1 に書いたものが読める（保存した 3 件が検索に当たる）
check "D1 に保存した記憶が検索に当たる" \
    "$(curl -s --max-time 30 -H "X-API-Key: ${ADMIN_KEY}" "${AUTH_URL}/search?query=worker&scope_id=worker-test" | jq -r '.count')" "3"

# D1 の書き出しを戻せること。D1 は SQL 文 1 つが 99,999 バイトまでで、1 文でも超えると取り込み全体を断る（docs/TEAM_SHARING.md 6.4）。
# 項目の長さの上限（memory-service/src/core/constants.ts）は、1 つの記憶の行がこの大きさに収まるように決めてある。
# どの項目も上限まで、1 文字 4 バイトの文字で埋めた記憶（と、その書き換えの履歴・要確認の印）を足してから、
# 上の API テストが書いた全データごと書き出して、空の D1 に戻す
WORST=$(MEMORY_URL="${URL}" python3 - <<'PYEOF'
import json, os, sys, urllib.request

url = os.environ["MEMORY_URL"]
E = "\U0001F389"                                    # UTF-8 で 4 バイトの文字


def call(method, path, body):
    req = urllib.request.Request(url + path, data=json.dumps(body).encode(), method=method, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=60) as res:
            return res.status, json.loads(res.read())
    except urllib.error.HTTPError as e:
        return e.code, {"error": e.read().decode()[:300]}


SCENES = ["design", "build", "test", "review", "release", "investigate", "operate"]
entry = {
    "content": E * 10000, "summary": E * 500, "headline": E * 80, "scenes": SCENES, "type": "knowledge", "scope": "project", "scope_id": E * 128, "category": "other",
    "tags": [E * 49 + chr(0x1F600 + i) for i in range(10)], "metadata": {"k": "'" * 2040},
    "key": E * 200, "source": "a" * 64, "session_id": E * 128, "source_ref": E * 500, "expires_at": "2099-01-01T00:00:00." + "1" * 44,
}
status, stored = call("POST", "/store", entry)
if status != 200:
    sys.exit(f"store {status}: {stored}")
mid = stored["id"]
# PATCH は NUL 以外の制御文字を除かない（/store は除く）。それが列に入っていても、書き出しを戻せることも一緒に確かめる
# （上限まで使った記憶とは別の記憶に書く。同じ記憶に書くと、その行が短くなって、最長の文を測れない）
CONTROL = "".join(chr(c) for c in range(1, 32)) + chr(127)
status, small = call("POST", "/store", {"content": "制御文字の確認", "headline": "制御文字の確認の見出し", "type": "work", "scope": "project", "scope_id": "worker-control", "category": "other", "tags": ["worker"]})
if status != 200:
    sys.exit(f"store {status}: {small}")
for target, body in ((mid, {"content": E * 9999 + "x", "summary": E * 499 + "x", "headline": E * 79 + "x", "scenes": SCENES}),     # 上限まで使った前の版が、履歴に残る
                     (mid, {"review_flag": "needs_review", "review_reason": E * 200}),
                     (small["id"], {"content": "制御文字 " + CONTROL + " NUL \x00 の後", "summary": CONTROL + "\x00", "source_ref": CONTROL + "\x00",
                                   "headline": "制御文字を書き直した記憶の見出し"})):
    status, res = call("PATCH", f"/memory/{target}", body)
    if status != 200:
        sys.exit(f"patch {status}: {res}")
print(mid)
PYEOF
) || WORST=""
check "どの項目も上限まで使った記憶を保存・書き換えできる" "$([ -n "${WORST}" ] && echo ok)" "ok"
EXPORTED=$(docker exec "${CONTAINER}" sh -c '
    cd /app && npx wrangler d1 export DB --local --output /tmp/export.sql > /tmp/export.log 2>&1 || { tail -5 /tmp/export.log; exit 1; }
    LC_ALL=C awk "{ if (length(\$0) > m) m = length(\$0) } END { print m + 0 }" /tmp/export.sql' 2>&1) || true
echo "  書き出しの最長の文: ${EXPORTED} バイト"
check "書き出しの最長の文が、D1 の上限（99,999 バイト）以内" \
    "$([ "${EXPORTED}" -gt 80000 ] 2>/dev/null && [ "${EXPORTED}" -le 99999 ] && echo ok)" "ok"
# 空の D1（名前と ID を変えた設定の、別の作業ディレクトリ）に戻し、記憶と履歴の数を元と比べる
COUNT_SQL="SELECT (SELECT count(*) FROM memories) || \"/\" || (SELECT count(*) FROM memory_revisions) || \"/\" || (SELECT count(*) FROM audit_logs) AS n"
RESTORED=$(docker exec "${CONTAINER}" sh -c '
    count() { npx wrangler d1 execute DB --local --json --command "$1" 2>/dev/null | grep "\"n\":" | tr -d " \n"; }
    cd /app && BEFORE=$(count "$1")
    mkdir -p /tmp/restore && cd /tmp/restore && ln -sf /app/node_modules /app/src /app/migrations /app/package.json . &&
    sed "s/00000000-0000-0000-0000-000000000000/11111111-1111-1111-1111-111111111111/; s/isac-memory\"/isac-memory-restored\"/" /app/wrangler.toml > wrangler.toml &&
    npx wrangler d1 execute DB --local --file /tmp/export.sql > /tmp/restore.log 2>&1 || { grep -o "ERROR.*" /tmp/restore.log | head -2; exit 1; }
    AFTER=$(count "$1")
    [ -n "${BEFORE}" ] && [ "${BEFORE}" = "${AFTER}" ] && echo "ok ${AFTER}" || echo "元: ${BEFORE} 戻した先: ${AFTER}"' sh "${COUNT_SQL}" 2>&1) || true
echo "  戻した後の記憶/履歴/監査ログの数: ${RESTORED}"
check "書き出したファイルを空の D1 に戻せて、記憶・履歴・監査ログの数が元と同じ" "${RESTORED%% *}" "ok"

echo "PASSED: ${PASSED}  FAILED: ${FAILED}"
[ "${FAILED}" -eq 0 ] || STATUS=1

if [ "${RUN_FULL}" = true ]; then
    echo ""
    echo "--- Memory Service を使うほかのテスト（認証なしで起動した Cloudflare 版に） ---"
    ISAC_TEST_URL="${URL}" pytest tests/test_auto_summary_worker.py tests/test_eval_context.py \
        tests/test_retag_memories.py tests/test_prune_memory_fragments.py -q --tb=short -p no:cacheprovider || STATUS=1
    for name in test_hooks test_integration test_todo; do
        LOG=$(mktemp)
        # シェルのテストの接続先は ISAC_TEST_URL で渡す（MEMORY_SERVICE_URL は見ない。tests/_isolate.sh）
        if ISAC_TEST_URL="${URL}" bash "${SCRIPT_DIR}/${name}.sh" > "${LOG}" 2>&1; then
            echo "✓ PASS: ${name}.sh"
        else
            STATUS=1
            echo "✗ FAIL: ${name}.sh"
            tail -30 "${LOG}"
        fi
        rm -f "${LOG}"
    done
fi

echo ""
if [ "${STATUS}" -eq 0 ]; then
    echo "すべてのテストが成功しました（Cloudflare 版）"
else
    echo "FAILED: Cloudflare 版のテスト"
    for name in "${CONTAINER}" "${AUTH_CONTAINER}"; do
        echo "--- ${name} のログ ---"
        docker logs "${name}" 2>&1 | grep -v "wrangler:info" | tail -20 || true
    done
fi
exit "${STATUS}"
