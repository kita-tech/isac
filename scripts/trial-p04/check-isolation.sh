#!/bin/bash -p
# 実機試験のコンテナの中で、普段の環境が見えないことを確かめる。1 つでも外れたら終了 2。
# run-container.sh がコンテナの中で最初に、run-claude.sh が毎回動かす。飛ばす引数や環境変数は無い。
set -eu
# 想定外の失敗や未設定の変数で止まったときも、終了値は 2 にそろえる
trap '[ "$?" = 0 ] || exit 2' EXIT
unset CDPATH
fail() {
    printf 'trial-p04 isolation: %s\n' "$1" >&2
    exit 2
}
[ "$#" = 0 ] || fail 'arguments'
[ -f /etc/isac-trial-image ] || fail 'not the trial image'
[[ "${HOME:-}" = /* ]] || fail 'HOME'
[ ! -e "$HOME/.isac" ] && [ ! -L "$HOME/.isac" ] || fail '~/.isac exists'
! type -P isac >/dev/null || fail 'isac is on PATH'
names=$(compgen -e) || fail 'environment'
for name in $names; do
    # 代理接続は、大文字小文字と種類を問わず名前で断る（値は出さない）。普段の Docker の設定から入ることがある
    case "$name" in
        ISAC_* | MEMORY_SERVICE_URL | DOCKER_HOST | *[Pp][Rr][Oo][Xx][Yy]*) fail "environment: $name" ;;
    esac
done
dir=$(cd -- "${BASH_SOURCE[0]%/*}/../../.." && pwd -P) || fail 'trial directory'
python3 -I -S - "$dir" "$HOME" <<'PY' || exit 2
"""見えているマウントを調べ、その後で普段の Memory Service のポートに TCP の接続だけを試す（何も送らない）。"""
import re
import socket
import sys

trial, home = sys.argv[1:]
KERNEL = {"proc", "sysfs", "tmpfs", "devtmpfs", "devpts", "mqueue", "cgroup", "cgroup2"}


def fail(message: str) -> None:
    print(f"trial-p04 isolation: {message}", file=sys.stderr)
    sys.exit(2)


def check_mounts() -> None:
    """コンテナの標準のマウントと、渡した場所 1 つのほかがあれば止める。知らない形は通さない。"""
    seen = 0
    with open("/proc/self/mountinfo", encoding="utf-8", errors="surrogateescape") as f:
        for line in f:
            left, _, right = line.partition(" - ")
            root, point = left.split()[3:5]
            point = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), point)
            kind = right.split()[0]
            if point == trial:
                seen += 1
            elif point in ("/", "/etc/hosts", "/etc/hostname", "/etc/resolv.conf"):
                continue
            elif point == home:
                if kind != "tmpfs" or root != "/":
                    fail("HOME is a host directory")
            elif re.match(r"/(proc|sys|dev)(/|$)", point):
                # /dev/console は devpts の中の 1 つ、/proc の一部は proc 自身を重ねたもの
                if kind not in KERNEL or (kind == "tmpfs" and root not in ("/", "/null")):
                    fail("a host directory is visible under /proc, /sys or /dev")
            else:
                fail("another host directory is visible")
    if seen != 1:
        fail("the trial directory is not mounted exactly once")


def gateways() -> list[str]:
    """既定の経路の相手（IPv4）。経路が無ければ空。"""
    found = []
    with open("/proc/net/route", encoding="ascii") as f:
        for line in f.readlines()[1:]:
            _, destination, gateway = line.split()[:3]
            if destination == "00000000":
                found.append(socket.inet_ntoa(bytes.fromhex(gateway)[::-1]))
    return found


try:
    check_mounts()
    hosts = ["127.0.0.1", *gateways(), "host.docker.internal"]
except (OSError, ValueError, IndexError):
    fail("cannot read /proc")
for host in hosts:
    try:
        socket.create_connection((host, 8100), timeout=2).close()
    except OSError:  # つながらない・名前が無い
        continue
    fail("port 8100 is reachable")
PY
