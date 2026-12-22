#!/bin/bash
set -eu
umask 077
# 外部コマンドより先に検査する。指定されたポートにも接続しない。
if [ "${MEMORY_SERVICE_URL+x}" = x ]; then
    if ! [[ "$MEMORY_SERVICE_URL" =~ ^http://127\.0\.0\.1:([1-9][0-9]{0,4})$ ]] || (( BASH_REMATCH[1] > 65535 )); then
        echo 'loopback only: unset MEMORY_SERVICE_URL' >&2
        exit 1
    fi
fi
unset CDPATH
here=$(cd -- "$(dirname "$0")" && pwd -P)
if [ "${1:-}" = --serve ]; then
    [ "$#" -le 2 ] || exit 2
    if [ "$#" = 2 ]; then
        [[ "$2" =~ ^[1-9][0-9]{0,4}$ ]] && (( $2 <= 65535 )) || exit 2
    fi
    cd "$here"
    [ -f seed-turn.mjs ] && [ -f stub_server.py ] || exit 1
    exec /usr/bin/env -i PATH="$here/tools:/usr/local/bin:/usr/bin:/bin" HOME="$here/home" python3 - "${2-0}" <<'PY'
import json
import os
import signal
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from stub_server import StubServer

routes = [
    dict(path_prefix="/me", body=dict(user_id="anonymous", team_id=None, role="member",
                                      is_admin=False, is_shared_admin_key=False, projects=[])),
    dict(path_prefix="/health", body=dict(status="healthy", auth_required=False)),
    dict(path_prefix="/stats/demo", body=dict(project_id="demo", stats={}, total_memories=0)),
    dict(path_prefix="/search", body=dict(memories=[])),
    dict(path_prefix="/projects/suggest", body=dict(exact_match=True, project_id="demo", suggestions=[])),
    dict(path_prefix="/context/demo/find", body=dict(scene=[
        dict(id="m1", headline="試行", scenes=["design"], review_flag=None)], extra=[])),
    dict(path_prefix="/memory/m1", body=dict(id="m1", scope="project", scope_id="demo",
         type="knowledge", content="合成データ", headline="試行", revision=1, review_flag=None,
         deprecated=False, provisional=False, session_id=None, access_count=0)),
    dict(path_prefix="/context/demo", body=dict(global_knowledge=[], team_knowledge=[],
         project_decisions=[], project_recent=[], my_todos=[], total_tokens=0)),
    dict(path_prefix="/usage/report", echo_turns="accepted", echo_session_id=True, body={}),
    dict(path_prefix="/store", body=dict(id="m2")),
]


# 書くのは既知の送信先だけ。未知のパスにも発言や秘密が含まれうる。
class TrialServer(StubServer):
    log_lock = threading.Lock()

    def _match(self, method: str, path: str) -> dict | None:
        return next((r for r in routes if r["path_prefix"] == path), None)

    def _serve(self, handler: BaseHTTPRequestHandler) -> None:
        path = handler.path.split("?")[0]
        known = path if self._match(handler.command, path) else "other"
        with self.log_lock, open("http.jsonl", "a") as log:
            print(json.dumps(dict(path=known)), file=log)
        super()._serve(handler)


stop = threading.Event()
for sig in (signal.SIGINT, signal.SIGTERM):
    signal.signal(sig, lambda *_: stop.set())
with TrialServer(routes, port=int(sys.argv[1])) as server:
    with tempfile.NamedTemporaryFile(dir=".", mode="w") as f:
        print(server.url, file=f, flush=True)
        os.link(f.name, "url")  # 完成した内容だけを公開。先に起動した試行を奪わない。
    try:
        stop.wait()
    finally:
        Path("url").unlink(missing_ok=True)
PY
fi
[ "$#" = 0 ] || exit 2
root=$(cd "$here/../.." && pwd -P)
base=$(cd -- "${TMPDIR:-/tmp}" && pwd -P)
case "$base" in *:*|*$'\n'*|*$'\r'*) exit 1 ;; esac
parent=$base
while :; do
    for item in .git .claude .claude.json CLAUDE.md CLAUDE.local.md .isac .isac.yaml .isac.secrets.yaml .mcp.json; do
        if [ -e "$parent/$item" ] || [ -L "$parent/$item" ]; then
            echo 'unsafe trial parent' >&2
            exit 1
        fi
    done
    [ "$parent" != / ] || break
    parent=$(dirname "$parent")
done
dir=$(mktemp -d "$base/isac-3f.XXXXXXXX")
trap 'rm -rf -- "$dir"' EXIT
mkdir "$dir/tools" "$dir/tmp"
for tool in node python3 jq; do
    path=$(type -P "$tool")
    [[ "$path" = /* ]] || exit 1
    ln -s "$path" "$dir/tools/$tool"
done
/usr/bin/env -i HOME="$dir/home" ISAC_GLOBAL_DIR="$dir/home/.isac" ISAC_LOCAL_BIN_DIR="$dir/home/.local/bin" \
    TMPDIR="$dir/tmp" PATH="$dir/tools:/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin" GIT_ALLOW_PROTOCOL=file \
    /bin/bash -eu -s -- "$dir" "$root" "$here" <<'BUILD'
dir=$1 root=$2 here=$3
git -c init.defaultBranch=main init -q "$dir/project"
mkdir -p "$HOME" "$dir/project/.claude"
cp "$here/"*.sh "$here/summarize.py" "$here/observe.py" "$root/tests/replay/stub_server.py" "$dir/"
printf 'project_id: demo\n' > "$dir/project/.isac.yaml"
(cd "$dir/project" && bash "$root/bin/isac" install >/dev/null)
test -s "$ISAC_GLOBAL_DIR/runtime/current"
printf "memory_service_url: http://127.0.0.1:1\n" > "$ISAC_GLOBAL_DIR/config.yaml"
"$root/packages/node_modules/.bin/esbuild" "$here/seed-turn.ts" --bundle --platform=node --format=esm \
    --outfile="$dir/seed-turn.mjs" --log-level=warning
printf '%s\n' '{"v":1,"profiles":[]}' > "$dir/trial-record.example.json"
BUILD
printf '%s\n' "$dir"
trap - EXIT
