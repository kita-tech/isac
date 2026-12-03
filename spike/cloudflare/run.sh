#!/bin/bash
# 検証環境の起動（Docker だけで動く。Cloudflare のアカウントは不要）。
#   bash run.sh up     # TypeScript 版を :8787、Python Workers 版を :8788 で起動
#   bash run.sh down   # 停止
# 起動後: python3 bench/make_data.py && python3 bench/bench.py seed|parity|time http://localhost:8787
set -e
cd "$(dirname "$0")"
USER_SPEC="$(id -u):$(id -g)"
COMMON=(--user "${USER_SPEC}" -e HOME=/work/.cache -e npm_config_cache=/work/.npm -e CI=1 -e UV_CACHE_DIR=/work/.cache/uv -v "${PWD}":/work)
SETUP='npm install --no-audit --no-fund >npm.log 2>&1 && npx wrangler d1 execute DB --local --file=/work/schema.sql >d1.log 2>&1'

case "${1:-up}" in
    up)
        docker build -q -f Dockerfile.py -t isac-spike-py-img . >/dev/null
        docker rm -f isac-spike-ts isac-spike-py >/dev/null 2>&1 || true
        docker run -d --name isac-spike-ts "${COMMON[@]}" -w /work/ts -p 127.0.0.1:8787:8787 node:22-bookworm \
            sh -c "${SETUP}; exec npx wrangler dev --ip 0.0.0.0 --port 8787" >/dev/null
        docker run -d --name isac-spike-py "${COMMON[@]}" -w /work/py -p 127.0.0.1:8788:8787 isac-spike-py-img \
            sh -c "${SETUP}; exec uv run pywrangler dev --ip 0.0.0.0 --port 8787" >/dev/null
        echo "起動中（初回は依存の取得で 1〜2 分）。確認: curl localhost:8787/health; curl localhost:8788/health"
        ;;
    down)
        docker rm -f isac-spike-ts isac-spike-py >/dev/null 2>&1 || true
        ;;
    *)
        echo "usage: bash run.sh up|down" >&2
        exit 1
        ;;
esac
