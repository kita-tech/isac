#!/bin/bash
set -euo pipefail
ROOT="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
work="$(CDPATH= cd -- "$work" && pwd)"
trap 'rm -rf "$work"' EXIT
export HOME="$work/家 'の' 中"
export ISAC_LOCAL_BIN_DIR="$HOME/.local/bin"
source "$ROOT/tests/_isolate.sh"
isac_test_isolate "$HOME"
export MEMORY_SERVICE_URL=http://127.0.0.1:1
cd "$HOME"
cp -R "$ROOT/packages/dist/runtime" runtime
cmp runtime/sensitive-patterns.json "$ROOT/.claude/hooks/sensitive-patterns.json"
if grep -E 'SYNTH-SECRET|ISAC_HOOK_TEST_CONFIG|fixtures/' runtime/* "$ROOT/packages/dist/check.mjs" >/dev/null; then
    echo "配布物に試験用の値が混入" >&2
    exit 1
else
    # 不一致（1）だけが成功。ファイル欠落などの読み取りエラーは失敗。
    [ "$?" = 1 ] || exit 1
fi
# 通信を試みた場合は、呼び出し側が失敗を握りつぶしても検出する。
cat > "$work/offline.cjs" <<'JS'
require("node:net").Socket.prototype.connect = global.fetch = () => process.exit(99);
JS
silent() {
    node "$@" >"$work/out" 2>"$work/err"
    [ ! -s "$work/out" ] && [ ! -s "$work/err" ] || exit 1
}
silent --require "$work/offline.cjs" runtime/hook.mjs --self-test
status=0
node --no-experimental-sqlite runtime/hook.mjs --self-test || status=$?
[ "$status" = 1 ]
[ -z "$(find "$ISAC_GLOBAL_DIR" -mindepth 1 -print)" ]
printf ' ' >> runtime/turn.mjs
status=0
node runtime/hook.mjs --self-test || status=$?
[ "$status" = 1 ]
# 本体を読み込めないときも通常の Hook は会話を止めない。
echo 'throw new Error("broken")' > runtime/hook-body.mjs
silent runtime/hook.mjs SessionStart
status=0
node runtime/hook.mjs --self-test || status=$?
[ "$status" = 1 ]
# 版を確かめる前に本体を読むと、終了値が 0 でも出力で分かる。
echo 'console.log("loaded")' > runtime/hook-body.mjs
echo 'Object.defineProperty(process.versions, "node", {value:"23.99.0"})' > "$work/old.cjs"
silent --require "$work/old.cjs" runtime/hook.mjs --self-test
echo "runtime dist PASS"
