#!/bin/bash
# web/dev.sh - 管理画面を手元で起動する（つなぐ先の Memory Service を選ぶ）
#
# 使い方: web/dev.sh <local|dev|prod>   （isac web <local|dev|prod> からも呼ばれる）
#   local … 普段使いの Docker 版（既定 http://127.0.0.1:8100。認証なしなら、ログインの画面を出さずに入る）
#   dev   … 練習用の Memory Service（Miniflare・認証あり・使い捨て）を起動し、見本を入れてからつなぐ
#   prod  … 本番の Memory Service（web/envs/prod.env の MEMORY_SERVICE_URL）
#
# つなぐ先の URL と SESSION_SECRET は、vite のプロセスにだけ渡す。シェルに export しない
# （MEMORY_SERVICE_URL は、フック・スキル・自動要約が最初に見る接続先と同じ名前のため。export すると Claude の記憶の行き先まで変わる）。
# 環境ごとの値は web/envs/<local|prod>.env（git の管理外）。web/ の直下に .env.* を置くと Void が起動しないので、別のフォルダに置く。
#
# 環境変数:
#   ISAC_WEB_PORT          管理画面のポート（既定 5299）
#   ISAC_WEB_DEV_MS_PORT   dev の Memory Service のポート（既定 8231）
#   ISAC_WEB_ENVS_DIR      環境ごとの値の置き場（既定 web/envs）
#   ISAC_WEB_DIR           管理画面の場所（既定 このファイルのある場所。テスト用）
#   ISAC_WEB_DEV_DRY_RUN=1 vite・docker を動かさず、渡す値を出して終わる（テスト用）
set -e

WEB_DIR="${ISAC_WEB_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
ENVS_DIR="${ISAC_WEB_ENVS_DIR:-${WEB_DIR}/envs}"
WEB_PORT="${ISAC_WEB_PORT:-5299}"
LOCAL_DEFAULT_URL="http://127.0.0.1:8100"

usage() {
    echo "使い方: web/dev.sh <local|dev|prod>   （isac web <local|dev|prod>）"
    echo "  local  普段使いの Docker 版 Memory Service（既定 ${LOCAL_DEFAULT_URL}）につなぐ"
    echo "  dev    練習用の Memory Service（Miniflare・認証あり・見本入り）を起動してつなぐ"
    echo "  prod   本番の Memory Service（web/envs/prod.env の MEMORY_SERVICE_URL）につなぐ"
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

# web/.env に MEMORY_SERVICE_URL があれば止まる（dev.sh が渡す値とどちらが使われるか曖昧なまま起動しない）
refuse_dotenv_url() {
    if [ -f "${WEB_DIR}/.env" ] && grep -qE '^[[:space:]]*MEMORY_SERVICE_URL[[:space:]]*=' "${WEB_DIR}/.env"; then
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

# $1 = Memory Service の URL。vite を前で動かす（値は vite のプロセスにだけ渡す）
start_web() {
    local url="${1%/}" secret
    secret="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))')"
    if [ "${ISAC_WEB_DEV_DRY_RUN:-}" = "1" ]; then
        printf 'MEMORY_SERVICE_URL=%s\n' "${url}"
        printf 'SESSION_SECRET_LENGTH=%s\n' "${#secret}"
        return 0
    fi
    echo "管理画面: http://localhost:${WEB_PORT}/ → Memory Service: ${url}"
    (cd "${WEB_DIR}" && env MEMORY_SERVICE_URL="${url}" SESSION_SECRET="${secret}" \
        node ./node_modules/vite/bin/vite.js --port "${WEB_PORT}" --strictPort)
}

TARGET="${1:-}"
case "${TARGET}" in
    local|dev|prod) ;;
    *)
        usage >&2
        exit 2
        ;;
esac

refuse_dotenv_url
require_node_and_deps

case "${TARGET}" in
    local)
        URL="$(read_env_url local)"
        URL="${URL:-${LOCAL_DEFAULT_URL}}"
        check_health "${URL}" "普段使いの Docker 版を起動してください: cd memory-service && docker compose up -d（URL は web/envs/local.env の MEMORY_SERVICE_URL で変えられます）"
        start_web "${URL}"
        ;;
    prod)
        URL="$(read_env_url prod)"
        if [ -z "${URL}" ]; then
            echo "ERROR: 本番の URL がありません。web/envs/prod.env に次の 1 行を書いてください（git の管理外）:" >&2
            echo "  MEMORY_SERVICE_URL=https://isac-memory.<アカウント>.workers.dev" >&2
            exit 1
        fi
        check_health "${URL}" "web/envs/prod.env の MEMORY_SERVICE_URL を確かめてください"
        start_web "${URL}"
        ;;
    dev)
        echo "ERROR: dev はまだありません" >&2
        exit 1
        ;;
esac
