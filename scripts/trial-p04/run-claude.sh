#!/bin/bash -p
# コンテナの中で Claude Code を始める。run-claude.sh [--server read|probe] [--check]
# 隔離 → 版の記録と原稿の一致 → ツールの一覧の完全一致 → 対話、の順に毎回進み、外れたら終了 2。
# 1 より前に claude を実行しない（--version も）。飛ばす引数や環境変数は作らない。
set -u
unset CDPATH
fail() {
    printf 'trial-p04 run-claude: %s\n' "$1" >&2
    exit 2
}
server=read check=
while [ "$#" -gt 0 ]; do
    case "$1" in
        --server) [ "$#" -ge 2 ] || fail '--server read|probe'; server=$2; shift 2 ;;
        --check) check=1; shift ;;
        *) fail 'unknown argument' ;;
    esac
done
case "$server" in read | probe) ;; *) fail '--server read|probe' ;; esac
here=$(cd -- "${BASH_SOURCE[0]%/*}" && pwd -P) || exit 2
dir=$(cd -- "$here/../../.." && pwd -P) || exit 2

# 1. 隔離
"$here/check-isolation.sh" || fail 'not isolated'

# 2. 版と、登録の原稿
claude --version > "$dir/claude-version" </dev/null || fail 'claude --version'
[ -f "$dir/mcp.json" ] && [ ! -L "$dir/mcp.json" ] && cmp -s -- "$dir/mcp-$server.json" "$dir/mcp.json" ||
    fail "mcp.json is not the $server original"

# 3. 実際に使えるツールとサーバーの名前。これ以外の出力は捨てる
cd -- "$dir/project" || exit 2
args=(--strict-mcp-config --mcp-config "$dir/mcp.json" --setting-sources project --tools "")
set -o pipefail
# MCP_CONNECTION_NONBLOCKING=0: -p の起動に、MCP の接続を待たせる（待たないと、一覧が空のまま出ることがある）
MCP_CONNECTION_NONBLOCKING=0 timeout 180 claude "${args[@]}" -p 'OK とだけ答えてください。' --output-format stream-json --verbose </dev/null 2>/dev/null |
    python3 -I -S -c '
import json
import sys

expected = {"read": ["mcp__isac-memory__memory_find", "mcp__isac-memory__memory_read"], "probe": []}[sys.argv[1]]
inits = []
for line in sys.stdin:
    try:
        event = json.loads(line)
        if event.get("type") == "system" and event.get("subtype") == "init":
            inits.append((sorted(map(str, event["tools"])), sorted(str(s["name"]) for s in event["mcp_servers"])))
    except (ValueError, KeyError, TypeError, AttributeError):
        sys.exit("trial-p04 run-claude: unexpected output")
for tools, servers in inits:
    print("servers", json.dumps(servers))
    print("tools", json.dumps(tools))
# EndConversation だけは、あってもなくてもよい（1 つまで）
allowed = [sorted(expected), sorted([*expected, "EndConversation"])]
sys.exit(0 if inits and all(t in allowed and s == ["isac-memory"] for t, s in inits) else 2)
' "$server" || fail 'the tool list does not match, or claude failed'
[ -z "$check" ] || exit 0

# 4. 対話
exec claude "${args[@]}"
