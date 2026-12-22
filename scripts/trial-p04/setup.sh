#!/bin/bash
# Phase 4 の実機試験の場所を作る（使い方は README.md）。
#   setup.sh [--url http://127.0.0.1:<ポート>]   作った場所の絶対パスを標準出力に 1 行出す
#   setup.sh --clean <作った場所>                この道具が作った場所だけを消す
# 失敗は終了 2 で、作りかけの場所を残さない。普段の設定・鍵・HOME は読まない。
set -eu
umask 077
unset CDPATH
fail() {
    printf 'trial-p04 setup: %s\n' "$1" >&2
    exit 2
}
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
root=$(cd -- "$here/../.." && pwd -P)

if [ "${1:-}" = --clean ]; then
    [ "$#" = 2 ] || fail '使い方: setup.sh --clean <作った場所>'
    dir=$2
    # 目印に書いた実体パスと、渡されたパスが同じときだけ消す（リンク・途中の ..・写した目印では消さない）
    [[ "$dir" = /* && "${dir##*/}" =~ ^isac-p04\.[A-Za-z0-9]{8}$ ]] || fail 'この道具が作った場所ではありません'
    [ -d "$dir" ] && [ ! -L "$dir" ] && [ -O "$dir" ] || fail 'この道具が作った場所ではありません'
    [ -f "$dir/.isac-trial-p04" ] && [ ! -L "$dir/.isac-trial-p04" ] || fail 'この道具が作った場所ではありません'
    [ "$(cat -- "$dir/.isac-trial-p04")" = "$dir" ] && [ "$(cd -- "$dir" && pwd -P)" = "$dir" ] || fail 'この道具が作った場所ではありません'
    rm -rf -- "$dir"
    exit 0
fi

# 何かを作る前に確かめる。8100 は普段の Memory Service のポート
url=
if [ "$#" -gt 0 ]; then
    [ "$#" = 2 ] && [ "$1" = --url ] || fail '使い方: setup.sh [--url http://127.0.0.1:<ポート>]'
    url=$2
    [[ "$url" =~ ^http://127\.0\.0\.1:([1-9][0-9]{0,4})$ ]] && [ "${BASH_REMATCH[1]}" -le 65535 ] &&
        [ "${BASH_REMATCH[1]}" != 8100 ] || fail '接続先は http://127.0.0.1:<ポート>（8100 以外）だけです'
fi
node=$(type -P node) && [[ "$node" = /* ]] || fail 'node がありません（24 以上）'
python=$(type -P python3) && [[ "$python" = /* ]] || fail 'python3 がありません'
esbuild="$root/packages/node_modules/.bin/esbuild"
[ -x "$esbuild" ] || fail 'packages で npm ci && npm run build を実行してください'
base=$(cd -- "${TMPDIR:-/tmp}" && pwd -P) || fail '一時の場所を使えません'
# docker の --mount・JSON・TOML・Claude の変数の展開で意味を持つ文字は受けない
case "$base" in *[,:\$\"\\]* | *[[:cntrl:]]*) fail 'TMPDIR に使えない文字があります' ;; esac

dir=$(mktemp -d "${base%/}/isac-p04.XXXXXXXX") || fail '一時の場所を作れません'
trap 'rm -rf -- "$dir"' EXIT
trap 'exit 2' HUP INT TERM
# 以降の子には、呼び出し元の環境変数（鍵・接続先・代理接続など）を渡さない
clean=(/usr/bin/env -i "PATH=${node%/*}:/usr/bin:/bin" "HOME=$dir" LANG=C.UTF-8)
mkdir "$dir/build"
bundle=(--bundle --platform=node --format=esm --log-level=warning)
printf '%s\n' 'import { buildHashFiles, computeBuildHash } from "./packages/cli/src/buildhash";' \
    'const root = process.argv[2]; const hash = computeBuildHash(root); if (!hash) process.exit(1);' \
    'console.log(JSON.stringify({ hash, files: buildHashFiles(root) }));' |
    (cd -- "$root" && "${clean[@]}" "$esbuild" "${bundle[@]}" --outfile="$dir/build/files.mjs") || fail '複写の一覧を作れません'
"${clean[@]}" "$node" "$dir/build/files.mjs" "$root" > "$dir/build/files.json" || fail 'ISAC のソースのファイルが足りません'
"${clean[@]}" "$esbuild" "$here/check-target.ts" "${bundle[@]}" --outfile="$dir/build/check-target.mjs" || fail 'check-target.ts を束ねられません'

"${clean[@]}" "$python" -I -S - "$root" "$dir" "$url" "$node" <<'PY' || fail '試験の場所を作れません'
import json
import os
import secrets
import shutil
import socket
import sys
from pathlib import Path

root, out = Path(sys.argv[1]), Path(sys.argv[2])
url, node = sys.argv[3:]
src = out / "src"
trial = "scripts/trial-p04"


def stop(message: str) -> None:
    print(f"trial-p04 setup: {message}", file=sys.stderr)
    sys.exit(2)


def walk(top: str) -> list[str]:
    """top の下のファイル（root からの相対パス）。node_modules は除き、リンクがあれば止める（外のファイルを持ち込まない）。"""
    found = []
    for parent, dirs, files in os.walk(root / top, onerror=lambda e: stop(f"{top} を読めません")):
        dirs[:] = [d for d in dirs if d not in ("node_modules", "__pycache__")]
        for name in dirs + files:
            path = Path(parent, name)
            if path.is_symlink() or not (path.is_dir() or path.is_file()):
                stop(f"複写の対象にリンクか特殊なファイルがあります: {path.relative_to(root)}")
        found += [Path(parent, f).relative_to(root).as_posix() for f in files]
    return found


built = json.loads((out / "build/files.json").read_text())
needed = [
    "bin/isac", "packages/dist/mcp.mjs", *built["files"],
    *(f"{trial}/{name}" for name in ("serve.sh", "run-claude.sh", "check-isolation.sh", "probe.mjs", "stub_adapter.py")),
    "tests/replay/__init__.py", "tests/replay/stub_server.py",
]
for name in needed:
    if (root / name).is_symlink() or not (root / name).is_file():
        stop(f"必要なファイルがありません: {name}")
if built["hash"] not in (root / "packages/dist/mcp.mjs").read_text(encoding="utf-8"):
    stop("生成物が古いか壊れています。packages で npm ci && npm run build を実行してください")
for name in sorted({*needed, *walk("bin"), *walk("packages")}):
    if Path(name).name in (".isac.secrets.yaml", ".git") or Path(name).name.startswith(".env"):
        continue
    (src / name).parent.mkdir(parents=True, exist_ok=True)
    shutil.copy(root / name, src / name)
shutil.move(out / "build/check-target.mjs", src / trial / "check-target.mjs")
shutil.rmtree(out / "build")

if not url:  # 空いているポートを選ぶ（コンテナの中では、ほかに使うものが無い）
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    if port == 8100:
        stop("ポートを選べません。もう一度実行してください")
    url = f"http://127.0.0.1:{port}"
key = "synthetic-p04-" + secrets.token_hex(16)
for name in ("home/.isac", "tmp", "tools", "project/.claude"):
    (out / name).mkdir(parents=True)
# コンテナの中ではリンク切れになり、イメージの /usr/local/bin/node が使われる
(out / "tools/node").symlink_to(node)
(out / "url").write_text(url + "\n")
(out / "key").write_text(key + "\n")
(out / "team").write_text("a\n")
(out / "project/.isac.yaml").write_text("project_id: trial-p04\n")
(out / "project/.claude/settings.json").write_text('{"disableAllHooks": true}\n')
(out / "expected.json").write_text(json.dumps(
    dict(url=url, key=key, project="trial-p04", globalDir=str(out / "home/.isac")), ensure_ascii=False) + "\n", encoding="utf-8")
# 登録の原稿。probe はホストが渡す環境をそのまま見るので、イメージの node を絶対パスで呼ぶ
commands = {
    "read": (str(src / trial / "serve.sh"), []),
    "probe": ("/usr/local/bin/node", [str(src / trial / "probe.mjs")]),
}
for kind, (command, args) in commands.items():
    server = dict(type="stdio", command=command, args=args)
    (out / f"mcp-{kind}.json").write_text(
        json.dumps({"mcpServers": {"isac-memory": server}}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    # JSON の文字列は、制御文字の無いパスでは TOML の基本文字列としても読める
    (out / f"codex-{kind}.toml").write_text(
        "[mcp_servers.isac-memory]\n"
        f"command = {json.dumps(command, ensure_ascii=False)}\n"
        f"args = {json.dumps(args, ensure_ascii=False)}\n"
        + ('enabled_tools = ["memory_find", "memory_read"]\n' if kind == "read" else ""), encoding="utf-8")
(out / ".isac-trial-p04").write_text(f"{out}\n", encoding="utf-8")
PY
trap - EXIT
printf '%s\n' "$dir"
