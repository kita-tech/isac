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
mkdir "$dir/src"
# 複写するのは copy-list.txt にあるファイルだけ。ほかは中身を読まない
"${clean[@]}" "$python" -I -S - "$root" "$dir/src" "$here/copy-list.txt" <<'PY' || fail '試験の場所を作れません'
import os
import stat
import sys
from pathlib import Path

root, src, listed = sys.argv[1:]
FOLDER = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def read(name: str) -> tuple[bytes, int]:
    """root の下の普通のファイルの中身と権限。途中のフォルダを含め、リンクはたどらない。"""
    *parents, last = name.split("/")
    if not last or {"", ".", ".."} & {*parents, last}:
        raise OSError
    at = os.open(root, FOLDER)
    try:
        for part in parents:
            at, old = os.open(part, FOLDER, dir_fd=at), at
            os.close(old)
        # O_NONBLOCK: 名前付きパイプで待たない
        with open(os.open(last, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=at), "rb") as f:
            info = os.fstat(f.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:  # ハードリンクも外のファイルでありうる
                raise OSError
            return f.read(), info.st_mode & 0o700
    finally:
        os.close(at)


for name in Path(listed).read_text(encoding="utf-8").split():
    try:
        data, mode = read(name)
    except OSError:
        print(f"trial-p04 setup: 必要なファイルが無いか、リンクか特殊なファイルです: {name}", file=sys.stderr)
        sys.exit(2)
    to = Path(src, name)
    to.parent.mkdir(parents=True, exist_ok=True)
    to.write_bytes(data)
    to.chmod(mode)
PY
# 束ねるのも照合も複写の中で行う。一覧に無いソースが生成物に入っていれば、ハッシュが合わない
trial="$dir/src/scripts/trial-p04"
bundle=(--bundle --platform=node --format=esm --log-level=warning)
printf '%s\n' 'import { readFileSync } from "node:fs"; import { computeBuildHash } from "./packages/cli/src/buildhash";' \
    'const hash = computeBuildHash(process.argv[2]);' \
    'if (!hash || !readFileSync(process.argv[2] + "/packages/dist/mcp.mjs", "utf8").includes(hash)) process.exitCode = 1;' |
    (cd -- "$dir/src" && "${clean[@]}" "$esbuild" "${bundle[@]}" --outfile="$dir/verify.mjs") || fail '生成物の照合を用意できません'
"${clean[@]}" "$node" "$dir/verify.mjs" "$dir/src" ||
    fail '生成物が古いか壊れているか、copy-list.txt に無いソースを含みます。packages で npm ci && npm run build を実行し、追跡しているソースを足したときは一覧にも足してください'
"${clean[@]}" "$esbuild" "$trial/check-target.ts" "${bundle[@]}" --outfile="$trial/check-target.mjs" || fail 'check-target.ts を束ねられません'
rm -- "$dir/verify.mjs" "$trial/check-target.ts"

"${clean[@]}" "$python" -I -S - "$dir" "$url" "$node" <<'PY' || fail '試験の場所を作れません'
import hashlib
import json
import secrets
import socket
import sys
from pathlib import Path

out = Path(sys.argv[1])
url, node = sys.argv[2:]
src = out / "src"
trial = "scripts/trial-p04"


def stop(message: str) -> None:
    print(f"trial-p04 setup: {message}", file=sys.stderr)
    sys.exit(2)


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
# 受け口は足すだけ。http.state は「止まった」と記録の全体のハッシュで、欠けたら分かる（形は stub_adapter.py の begin と同じ）
(out / "http.jsonl").touch()
(out / "http.state").write_text(f"stopped {hashlib.sha256(b'').hexdigest()}\n")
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
