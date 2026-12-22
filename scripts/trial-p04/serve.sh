#!/bin/bash -p
# ホストに登録する MCP サーバー。環境を空から作り、実効の接続先を照合してから、複写した isac を起動する。
# -p: 親の BASH_ENV と、環境で渡された関数を読まない。
set -eu
unset CDPATH
[ "$#" = 0 ] || exit 2
dir=$(cd -- "${BASH_SOURCE[0]%/*}/../../.." && pwd -P)
exec /usr/bin/env -i HOME="$dir/home" ISAC_GLOBAL_DIR="$dir/home/.isac" TMPDIR="$dir/tmp" LANG=C.UTF-8 \
    PATH="$dir/tools:/usr/local/bin:/usr/bin:/bin" \
    MEMORY_SERVICE_URL="$(<"$dir/url")" ISAC_MEMORY_API_KEY="$(<"$dir/key")" \
    /bin/bash -c '
        node "$1/src/scripts/trial-p04/check-target.mjs" "$1" </dev/null >&2 || exit 2
        exec "$1/src/bin/isac" mcp serve --stdio --project-dir "$1/project"
    ' serve "$dir"
