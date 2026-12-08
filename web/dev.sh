#!/bin/bash
# web/dev.sh - 管理画面を手元で起動する（つなぐ先の Memory Service を選ぶ）
#
# 使い方: web/dev.sh <local|dev> [--from-prod]   （isac web <local|dev> からも呼ばれる）
#   local … 普段使いの Docker 版（既定 http://127.0.0.1:8100。認証なしなら、ログインの画面を出さずに入る）
#   dev   … 練習用の Memory Service（Miniflare・認証あり・使い捨て）を起動し、見本を入れてからつなぐ
#   dev --from-prod … 練習用の Memory Service を、本番の D1 の写しで起動してつなぐ（本番には書かない。写しは終わるときにコンテナと一緒に消える）
# 本番に直接つなぐ prod は廃止した（作りかけの画面が本番の記憶を書き換えうるため。docs/superpowers/specs/2026-12-08-web-dev-from-prod-design.md）
#
# つなぐ先の URL と SESSION_SECRET は、vite のプロセスにだけ渡す。シェルに export しない
# （MEMORY_SERVICE_URL は、フック・スキル・自動要約が最初に見る接続先と同じ名前のため。export すると Claude の記憶の行き先まで変わる）。
# local の URL を変えるときは web/envs/local.env（git の管理外）。web/ の直下に .env.* を置くと Void が起動しないので、別のフォルダに置く。
#
# 環境変数:
#   ISAC_WEB_PORT          管理画面のポート（既定 5299）
#   ISAC_WEB_DEV_MS_PORT   dev の Memory Service のポート（既定 8231）
#   ISAC_WEB_ENVS_DIR      環境ごとの値の置き場（既定 web/envs）
#   ISAC_WEB_DIR           管理画面の場所（既定 このファイルのある場所。テスト用）
#   ISAC_WEB_SERVICE_DIR   memory-service の場所（既定 このファイルの隣。テスト用。--from-prod の wrangler と wrangler.prod.toml を探す）
#   ISAC_WEB_DEV_DRY_RUN=1 vite・docker を動かさず、渡す値を出して終わる（テスト用）
set -e

WEB_DIR="${ISAC_WEB_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
ENVS_DIR="${ISAC_WEB_ENVS_DIR:-${WEB_DIR}/envs}"
WEB_PORT="${ISAC_WEB_PORT:-5299}"
LOCAL_DEFAULT_URL="http://127.0.0.1:8100"
# dev の練習用の Memory Service（中身は見本だけの使い捨てなので、管理者キーは決まった値でよい。ほかの環境に使わない）
DEV_MS_PORT="${ISAC_WEB_DEV_MS_PORT:-8231}"
DEV_CONTAINER="isac-memory-webdev"
DEV_ADMIN_KEY="local-admin-key-0123456789"
SERVICE_DIR="${ISAC_WEB_SERVICE_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/memory-service}"

usage() {
    echo "使い方: web/dev.sh <local|dev> [--from-prod]   （isac web <local|dev> [--from-prod]）"
    echo "  local  普段使いの Docker 版 Memory Service（既定 ${LOCAL_DEFAULT_URL}）につなぐ"
    echo "  dev    練習用の Memory Service（Miniflare・認証あり・見本入り）を起動してつなぐ"
    echo "  dev --from-prod  練習用の Memory Service を本番の D1 の写しで起動する（Cloudflare へのログインと memory-service/wrangler.prod.toml が要る）"
}

# <envs>/<name>.env から MEMORY_SERVICE_URL の値を読む（source しない。ほかのキーは警告して使わない）。無ければ空
read_env_url() {
    local file="${ENVS_DIR}/$1.env" line key value url=""
    [ -f "${file}" ] || return 0
    while IFS= read -r line || [ -n "${line}" ]; do
        line="${line%$'\r'}"
        case "${line}" in
            ''|'#'*) continue ;;
        esac
        key="${line%%=*}"
        key="${key#"${key%%[![:space:]]*}"}"
        key="${key%"${key##*[![:space:]]}"}"
        if [ "${key}" != "MEMORY_SERVICE_URL" ] || [ "${line}" = "${key}" ]; then
            [ -n "${key}" ] && echo "WARNING: ${file} の ${key} は使いません（読むのは MEMORY_SERVICE_URL だけ）" >&2
            continue
        fi
        value="${line#*=}"
        value="${value#"${value%%[![:space:]]*}"}"
        value="${value%"${value##*[![:space:]]}"}"
        case "${value}" in
            \"*\") value="${value#\"}"; value="${value%\"}" ;;
            \'*\') value="${value#\'}"; value="${value%\'}" ;;
        esac
        url="${value}"
    done < "${file}"
    printf '%s' "${url}"
}

# node が PATH に無ければ nvm を読む。依存が無ければ入れ方を出して止まる（勝手に入れない）
require_node_and_deps() {
    if ! command -v node > /dev/null 2>&1 && [ -s "${NVM_DIR:-${HOME}/.nvm}/nvm.sh" ]; then
        # shellcheck disable=SC1091
        . "${NVM_DIR:-${HOME}/.nvm}/nvm.sh" > /dev/null 2>&1 || true
    fi
    if ! command -v node > /dev/null 2>&1; then
        echo "ERROR: node がありません（Node 24.22 以上か 26.12 以上。nvm なら source ~/.nvm/nvm.sh）" >&2
        exit 1
    fi
    if [ ! -d "${WEB_DIR}/node_modules/void" ] || [ ! -d "${WEB_DIR}/.void" ]; then
        echo "ERROR: 管理画面の依存が入っていません。次を流してください:" >&2
        echo "  cd ${WEB_DIR} && npm install --ignore-scripts && npx void prepare" >&2
        exit 1
    fi
}

# web/.env に MEMORY_SERVICE_URL があれば止まる（dev.sh が渡す値とどちらが使われるか曖昧なまま起動しない）。
# Void の .env の読み方に合わせ、export 付きと「KEY: value」の書き方も見る
refuse_dotenv_url() {
    if [ -f "${WEB_DIR}/.env" ] && grep -qE '^[[:space:]]*(export[[:space:]]+)?MEMORY_SERVICE_URL[[:space:]]*[:=]' "${WEB_DIR}/.env"; then
        echo "ERROR: web/.env に MEMORY_SERVICE_URL があります。消してください" >&2
        echo "  （dev.sh が渡す値と web/.env の値のどちらが使われるか分からないため。つなぐ先は dev.sh の引数と web/envs/ で決めます）" >&2
        exit 1
    fi
}

# $1 = URL、$2 = 届かないときの案内。/health に届かなければ止まる
check_health() {
    if ! curl -sf --connect-timeout 2 --max-time 5 -o /dev/null "$1/health"; then
        echo "ERROR: Memory Service に届きません（$1）" >&2
        echo "  $2" >&2
        exit 1
    fi
}

# 終わるとき（Ctrl+C・TERM を含む）に、起動した vite と dev のコンテナを止める
VITE_PID=""
DEV_STARTED=""
PROD_SQL=""
cleanup() {
    # 本番の D1 の写し（--from-prod）を手元に残さない（成功・失敗・Ctrl+C・TERM のどれでも）
    if [ -n "${PROD_SQL}" ]; then
        rm -f "${PROD_SQL}"
    fi
    if [ -n "${VITE_PID}" ]; then
        kill "${VITE_PID}" > /dev/null 2>&1 || true
        wait "${VITE_PID}" 2> /dev/null || true
    fi
    if [ -n "${DEV_STARTED}" ]; then
        docker rm -f "${DEV_CONTAINER}" > /dev/null 2>&1 || true
    fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# $1 = Memory Service の URL。vite を動かし、終わるまで待つ（値は vite のプロセスにだけ渡す）
start_web() {
    local url="${1%/}" secret status=0
    secret="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))')"
    if [ "${ISAC_WEB_DEV_DRY_RUN:-}" = "1" ]; then
        printf 'MEMORY_SERVICE_URL=%s\n' "${url}"
        printf 'SESSION_SECRET_LENGTH=%s\n' "${#secret}"
        return 0
    fi
    echo "管理画面: http://localhost:${WEB_PORT}/ → Memory Service: ${url}"
    # 裏で動かして PID を持ち、シグナルで止められたときに cleanup が vite も止める
    # （スクリプトの中で & で動かしたものは Ctrl+C の SIGINT を受けないので、止めるのは cleanup の役目）
    (cd "${WEB_DIR}" && exec env MEMORY_SERVICE_URL="${url}" SESSION_SECRET="${secret}" \
        node ./node_modules/vite/bin/vite.js --port "${WEB_PORT}" --strictPort) &
    VITE_PID=$!
    wait "${VITE_PID}" || status=$?
    VITE_PID=""
    return "${status}"
}

# --from-prod: 本番の D1 を一時ファイル（PROD_SQL。0600）に書き出す。本番に対して流すのは d1 export（読み出し）だけ。
# 用意が無い・書き出せなければ 1 で終わる（一時ファイルは cleanup が消す）
export_prod_d1() {
    if [ ! -f "${SERVICE_DIR}/wrangler.prod.toml" ] || [ ! -x "${SERVICE_DIR}/node_modules/.bin/wrangler" ]; then
        echo "ERROR: 本番の D1 から写しを取る用意がありません。次を確かめてください:" >&2
        echo "  - memory-service/wrangler.prod.toml（本番の database_id を書いた写し。docs/TEAM_SHARING.md 6.2）" >&2
        echo "  - wrangler: cd memory-service && npm ci" >&2
        echo "  - Cloudflare へのログイン: cd memory-service && npx wrangler login" >&2
        exit 1
    fi
    # mktemp は 0600 で作る。TMPDIR が相対パスだと相対パスが返り、wrangler（memory-service/ で動く）が別の場所に書くので、絶対パスにする
    PROD_SQL="$(mktemp "${TMPDIR:-/tmp}/isac-web-prod.XXXXXX")"
    PROD_SQL="$(cd "$(dirname "${PROD_SQL}")" && pwd -P)/$(basename "${PROD_SQL}")"
    echo "本番の D1 の写しを取ります（読み出しだけ。チーム全員の記憶が入ります。終わるときに消します）..."
    if ! (cd "${SERVICE_DIR}" && ./node_modules/.bin/wrangler -c wrangler.prod.toml d1 export DB --remote --output "${PROD_SQL}"); then
        echo "ERROR: 本番の D1 を書き出せませんでした。Cloudflare にログインしているか（cd memory-service && npx wrangler login）を確かめてください" >&2
        exit 1
    fi
    # 確認に No と答えると、wrangler は何も書かずに 0 で終わる。空の写しで起動して「本物で確かめた」と思わせない
    if [ ! -s "${PROD_SQL}" ]; then
        echo "ERROR: 本番の D1 の書き出しが空です（確認で中止したなど）。起動しません" >&2
        exit 1
    fi
}

# dev: 練習用の Memory Service（Miniflare。Docker の中の wrangler dev。認証あり）を空から起動し、見本を入れる。
# tests/test_web.sh・tests/test_service_worker.sh と同じ起動の形。終わるとき（Ctrl+C を含む）にコンテナを消す
start_dev_memory_service() {
    local url="http://127.0.0.1:${DEV_MS_PORT}" waited=0
    if ! command -v docker > /dev/null 2>&1; then
        echo "ERROR: docker がありません（dev は練習用の Memory Service を Docker で動かします）" >&2
        exit 1
    fi
    # 動いていれば、ほかの dev（別のターミナルや AI の操作）が使っている。消さずに止まる（消すと相手の画面がつながらなくなる）
    if [ -n "$(docker ps -q --filter "name=^${DEV_CONTAINER}\$")" ]; then
        echo "ERROR: 練習用の Memory Service（コンテナ ${DEV_CONTAINER}）がもう動いています。ほかの dev.sh dev が使っているかもしれません" >&2
        echo "  そちらを Ctrl+C で止めてから起動し直してください。前回の残りなら消してから: docker rm -f ${DEV_CONTAINER}" >&2
        exit 1
    fi
    # 止まった残り（前回の異常終了など）は消して作り直す
    if [ -n "$(docker ps -aq --filter "name=^${DEV_CONTAINER}\$")" ]; then
        docker rm -f "${DEV_CONTAINER}" > /dev/null 2>&1 || true
    fi
    # 同時起動で止まるときに本番から取らないように、確かめの後で書き出す
    local mounts=() wait_limit=90
    if [ -n "${FROM_PROD}" ]; then
        export_prod_d1
        mounts=(-v "${PROD_SQL}:/tmp/prod.sql:ro")
        wait_limit=300
    fi
    DEV_STARTED=1
    echo "練習用の Memory Service を起動します（${url}。初回はイメージのビルドで時間がかかります）..."
    docker build -q --target build -t isac-memory-build "${SERVICE_DIR}" > /dev/null
    docker run -d --name "${DEV_CONTAINER}" -p "127.0.0.1:${DEV_MS_PORT}:8787" \
        -e WRANGLER_SEND_METRICS=false -e CI=1 -e SSL_CERT_FILE=/tmp/ca.pem \
        -v "${SERVICE_DIR}/migrations:/app/migrations:ro" \
        -v "${SERVICE_DIR}/wrangler.toml:/app/wrangler.toml:ro" \
        "${mounts[@]}" \
        isac-memory-build sh -c '
            node -e "process.stdout.write(require(\"node:tls\").rootCertificates.join(\"\n\"))" > /tmp/ca.pem &&
            if [ -f /tmp/prod.sql ]; then npx wrangler d1 execute DB --local --file /tmp/prod.sql; fi &&
            npx wrangler d1 migrations apply DB --local &&
            exec npx wrangler dev --ip 0.0.0.0 --port 8787 --var "ADMIN_API_KEY:$1"' sh "${DEV_ADMIN_KEY}" > /dev/null
    while ! curl -sf --connect-timeout 2 --max-time 5 "${url}/health" 2>/dev/null | grep -q '"auth_required":[[:space:]]*true'; do
        if [ "${waited}" -ge "${wait_limit}" ] || [ -z "$(docker ps -q --filter "name=^${DEV_CONTAINER}\$")" ]; then
            echo "ERROR: 練習用の Memory Service が起動しません（${url}）" >&2
            docker logs "${DEV_CONTAINER}" 2>&1 | tail -30 >&2
            exit 1
        fi
        sleep 1
        waited=$((waited + 1))
    done
    if [ -n "${FROM_PROD}" ]; then
        rm -f "${PROD_SQL}"
        PROD_SQL=""
        echo "本番の D1 の写しで起動しました（見本は入れません。ログインは自分の本番のキーか、管理者キー ${DEV_ADMIN_KEY}）"
        return 0
    fi
    node "${WEB_DIR}/scripts/seed-dev.ts" "${url}" "${DEV_ADMIN_KEY}"
}

TARGET="${1:-}"
FROM_PROD=""
case "${TARGET}" in
    local|dev) ;;
    prod)
        echo "ERROR: prod（本番の Memory Service に直接つなぐ）は廃止しました（作りかけの画面が本番の記憶を書き換えうるため）" >&2
        echo "  本番のデータで確かめるなら: isac web dev --from-prod（本番の D1 の写しを練習用の Memory Service に入れて起動します）" >&2
        exit 2
        ;;
    *)
        usage >&2
        exit 2
        ;;
esac
if [ "$#" -gt 2 ]; then
    usage >&2
    exit 2
fi
if [ "$#" -eq 2 ]; then
    if [ "${TARGET}" != "dev" ] || [ "$2" != "--from-prod" ]; then
        usage >&2
        exit 2
    fi
    FROM_PROD=1
fi

refuse_dotenv_url
require_node_and_deps

case "${TARGET}" in
    local)
        URL="$(read_env_url local)"
        URL="${URL:-${LOCAL_DEFAULT_URL}}"
        check_health "${URL}" "普段使いの Docker 版を起動してください: cd memory-service && docker compose up -d（URL は web/envs/local.env の MEMORY_SERVICE_URL で変えられます）"
        start_web "${URL}"
        ;;
    dev)
        if [ "${ISAC_WEB_DEV_DRY_RUN:-}" != "1" ]; then
            start_dev_memory_service
        fi
        start_web "http://127.0.0.1:${DEV_MS_PORT}"
        ;;
esac
